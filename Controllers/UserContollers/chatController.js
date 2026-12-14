// =====================================================
// 💬 STAGE CHAT — student ↔ trainer ↔ manager  (replaces the request forms)
//
//   • One chat per student per language + stage. The student just types
//     ("I can't attend class for one week").
//   • Their own class trainer (stage + online section / offline) sees it and
//     replies, or taps "Send to manager".
//   • The manager / admin sees EVERY chat and can:
//       – reply  → student AND trainer see it
//       – note   → only the trainer sees it (e.g. "I called him, solved")
//       – solve  → trainer sees "Solved" (the student is NOT told)
//   • Student gets a notification for every reply from trainer / manager
//     (never for notes or "solved").
//   • Promoted Stage 1 → Stage 2: the Stage 1 chat stays as history
//     (read-only for everybody) and a new Stage 2 chat starts.
//   • Trainers never see the student's phone number — managers do.
//
//   GET  /api/chat/mine                 student: current chats + old (read-only)
//   GET  /api/chat/trainer              teacher: chats of my students
//   GET  /api/chat/manager              manager/admin: all chats (filters)
//   GET  /api/chat/unread               badge count for my side
//   GET  /api/chat/:id?before=ISO       messages (marks read)
//   POST /api/chat/:id/messages         { text, internal? (manager only) }
//   POST /api/chat/:id/escalate         { note? }  trainer → manager
//   POST /api/chat/:id/solve            { note? }  manager / admin
// =====================================================
const mongoose = require("mongoose");
const { streamName } = require("../../utils/streamName"); // 🧩 A → "Stream E1"
const ChatThread = require("../../Models/chatThread");
const ChatMessage = require("../../Models/chatMessage");
const User = require("../../Models/users");
const { STAGES, isLive, fields } = require("../../utils/stageAccess");
const { stageBatch } = require("../../utils/batches");
const push = require("../../utils/push");
const { dateKey } = require("../../utils/time");

const STAFF = ["manager", "admin"];
const LANGS = ["English", "Hindi"];
const PAGE = 60; // messages per page
const MAX_PER_DAY = 120; // anti-spam: messages a student may send in 24 h
const MAX_LEN = 1000;

const isId = (v) => mongoose.Types.ObjectId.isValid(String(v || ""));
const stageNo = (st) => String(st || "").toLowerCase().replace(/[^0-9]/g, "");
const normLang = (v) => {
  const s = String(v || "").trim().toLowerCase();
  return s === "hindi" ? "Hindi" : s === "english" ? "English" : null;
};
const secKey = (v) =>
  String(v || "")
    .toLowerCase()
    .replace(/section|sec|\s|-/g, "")
    .trim();
const modeOf = (u) => (String((u && u.mode) || "online").toLowerCase() === "offline" ? "offline" : "online");
const sectionFor = (u, language) =>
  modeOf(u) === "online" && language === "English" && secKey(u.onlineSection) && secKey(u.onlineSection) !== "none"
    ? String(u.onlineSection).replace(/section/i, "").trim().toUpperCase()
    : "";
const classLabel = (t) =>
  `${t.language} • Stage ${stageNo(t.stage)}${t.section ? ` • ${streamName(t.section)}` : ""} • ${t.mode === "offline" ? "Offline" : "Online"}`;
const preview = (s) => {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > 90 ? `${t.slice(0, 87)}…` : t;
};

// ---------------------------------------------------------------
// who teaches this chat's class? (same rule as class requests)
// ---------------------------------------------------------------
const trainersOf = async (thread) => {
  try {
    const { trainersFor } = require("./classRequestController")._internal;
    return await trainersFor({ mode: thread.mode, language: thread.language, stage: thread.stage, section: thread.section });
  } catch (e) {
    console.warn("chat trainersOf:", e.message);
    return [];
  }
};

/** online manager for online students, offline manager for offline (else every manager / admin) */
const managersFor = async (mode) => {
  let list = await User.find({ role: "manager", mode }).select("_id name").lean();
  if (!list.length) list = await User.find({ role: { $in: STAFF } }).select("_id name").lean();
  return list;
};

/** may this trainer see the chat? (current class trainer, or the trainer of that old stage) */
const trainerMay = async (user, thread) => {
  const list = await trainersOf(thread);
  return list.some((t) => String(t._id) === String(user._id));
};

const sideOf = (user) => (user.role === "student" ? "student" : user.role === "teacher" ? "teacher" : STAFF.includes(user.role) ? "staff" : "");

// ---------------------------------------------------------------
// live update + phone notification
// ---------------------------------------------------------------
const emit = (req, ids, thread) => {
  if (!req.io) return;
  const payload = { threadId: String(thread._id), at: Date.now() };
  for (const id of new Set(ids.map(String))) req.io.to(id).emit("chat_update", payload);
  req.io.to("admin_room").emit("chat_update", payload);
};
const notify = (ids, title, body, thread) => {
  const list = [...new Set(ids.map(String))].filter(Boolean);
  if (!list.length) return;
  push.later(() =>
    push.toUsers(list, {
      title,
      body: body.length > 170 ? `${body.slice(0, 167)}…` : body,
      data: { type: "chat", click: "chat", id: String(thread._id) },
    })
  );
};

// ---------------------------------------------------------------
// views
// ---------------------------------------------------------------
const threadView = (t, side, extra = {}) => ({
  id: String(t._id),
  studentId: String(t.student && t.student._id ? t.student._id : t.student),
  studentName: t.studentName,
  language: t.language,
  stage: t.stage,
  mode: t.mode,
  section: t.section,
  batchTime: t.batchTime,
  classLabel: classLabel(t),
  lastMessageAt: t.lastMessageAt,
  lastText: t.lastText,
  lastFrom: t.lastFrom,
  unread: side === "student" ? t.unreadStudent : side === "teacher" ? t.unreadTrainer : t.unreadManager,
  // status is for staff + trainers only (the student never sees "solved")
  ...(side !== "student"
    ? {
        status: t.status,
        escalatedByName: t.escalatedByName,
        escalatedAt: t.escalatedAt,
        solvedByName: t.solvedByName,
        solvedAt: t.solvedAt,
      }
    : {}),
  ...extra,
});

const msgView = (m, me) => ({
  id: String(m._id),
  role: m.role,
  byName: m.byName,
  text: m.text,
  internal: !!m.internal,
  kind: m.kind || "text",
  at: m.at,
  mine: me ? String(m.by) === String(me) : false,
});

// ---------------------------------------------------------------
// threads for a student: one per CURRENT class (created when first needed)
// ---------------------------------------------------------------
const currentThreads = async (u) => {
  const out = [];
  for (const language of LANGS) {
    for (const stage of STAGES) {
      if (!isLive(u, language, stage)) continue;
      const snap = {
        studentName: u.name || "",
        mode: modeOf(u),
        section: sectionFor(u, language),
        batchTime: stageBatch(u, language, stage) || "",
      };
      const t = await ChatThread.findOneAndUpdate(
        { student: u._id, language, stage },
        { $set: snap, $setOnInsert: { student: u._id, language, stage } },
        { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
      ).lean();
      out.push(t);
    }
  }
  return out;
};

// ---------------------------------------------------------------
// STUDENT  GET /api/chat/mine
// ---------------------------------------------------------------
const mine = async (req, res) => {
  try {
    const u = req.user;
    if (!u || u.role !== "student") return res.status(403).json({ message: "Students only" });
    const me = await User.findById(u._id).lean();
    if (!me) return res.status(404).json({ message: "User not found" });
    const current = me.isDropout ? [] : await currentThreads(me);
    const currentIds = new Set(current.map((t) => String(t._id)));
    const old = await ChatThread.find({ student: me._id, lastMessageAt: { $ne: null } })
      .sort({ lastMessageAt: -1 })
      .lean();
    const chats = [];
    for (const t of current) {
      const trainers = await trainersOf(t);
      chats.push(threadView(t, "student", { closed: false, trainerNames: trainers.map((x) => x.name) }));
    }
    res.set("Cache-Control", "no-store");
    res.status(200).json({
      chats,
      old: old.filter((t) => !currentIds.has(String(t._id))).map((t) => threadView(t, "student", { closed: true })),
    });
  } catch (e) {
    console.error("chat mine error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

/** closed = the student is no longer in this stage (promoted / dropout) → read-only */
const closedMap = async (threads) => {
  const ids = [...new Set(threads.map((t) => String(t.student && t.student._id ? t.student._id : t.student)))];
  const students = ids.length
    ? await User.find({ _id: { $in: ids } })
        .select("name phone isDropout mode onlineSection englishAccess hindiAccess batchTime englishBatch hindiBatch")
        .lean()
    : [];
  const byId = new Map(students.map((s) => [String(s._id), s]));
  return {
    student: (t) => byId.get(String(t.student && t.student._id ? t.student._id : t.student)),
    // 🕐 the student's CURRENT class timing for this stage (admin may have changed it)
    batch: (t) => {
      const s = byId.get(String(t.student && t.student._id ? t.student._id : t.student));
      return (s && stageBatch(s, t.language, t.stage)) || t.batchTime || "";
    },
    closed: (t) => {
      const s = byId.get(String(t.student && t.student._id ? t.student._id : t.student));
      return !s || !isLive(s, t.language, t.stage);
    },
  };
};

// ---------------------------------------------------------------
// TRAINER  GET /api/chat/trainer?old=1
// ---------------------------------------------------------------
const trainerList = async (req, res) => {
  try {
    const me = await User.findById(req.user._id).select("name role language mode teacherStage teacherSection").lean();
    if (!me || me.role !== "teacher") return res.status(403).json({ message: "Trainers only" });
    if (/^club$/i.test(String(me.teacherSection || ""))) return res.status(200).json({ chats: [], old: [] });
    const language = normLang(me.language) || "English";
    const n = stageNo(me.teacherStage);
    const q = { language, mode: modeOf(me), lastMessageAt: { $ne: null } };
    // Hindi stage merged into my class → those chats too
    const stages = new Set([`stage${n}`]);
    if (language === "Hindi") {
      try {
        const { hostOfStage } = require("./hindiStageMergeController");
        for (const st of STAGES) {
          const m = await hostOfStage(st);
          if (m && stageNo(m.hostStage) === n) stages.add(st);
        }
      } catch (_) {}
    }
    q.stage = { $in: [...stages] };
    let threads = await ChatThread.find(q).sort({ lastMessageAt: -1 }).limit(500).lean();
    // online English: my section only (if I have one)
    const mySec = secKey(me.teacherSection);
    if (language === "English" && q.mode === "online" && mySec && mySec !== "none") {
      threads = threads.filter((t) => !t.section || secKey(t.section) === mySec);
    }
    const cm = await closedMap(threads);
    const chats = [];
    const old = [];
    for (const t of threads) {
      const v = threadView(t, "teacher", { closed: cm.closed(t), batchTime: cm.batch(t) });
      (v.closed ? old : chats).push(v);
    }
    res.set("Cache-Control", "no-store");
    res.status(200).json({ chats, old });
  } catch (e) {
    console.error("chat trainer list error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// ---------------------------------------------------------------
// MANAGER / ADMIN  GET /api/chat/manager?status=&language=&mode=&stage=&section=&q=
// ---------------------------------------------------------------
const managerList = async (req, res) => {
  try {
    const q = { lastMessageAt: { $ne: null } };
    if (["open", "with_manager", "solved"].includes(String(req.query.status || ""))) q.status = req.query.status;
    const language = normLang(req.query.language);
    if (language) q.language = language;
    if (["online", "offline"].includes(String(req.query.mode || ""))) q.mode = req.query.mode;
    if (req.query.stage && STAGES.includes(String(req.query.stage))) q.stage = req.query.stage;
    const section = String(req.query.section || "").trim().toUpperCase();
    if (/^[A-Z0-9]{1,3}$/.test(section)) q.section = section;
    const name = String(req.query.q || "").trim();
    if (name) q.studentName = { $regex: name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
    const threads = await ChatThread.find(q).sort({ lastMessageAt: -1 }).limit(400).lean();
    const cm = await closedMap(threads);
    const [withManager, unread, sections] = await Promise.all([
      ChatThread.countDocuments({ status: "with_manager", lastMessageAt: { $ne: null } }),
      ChatThread.countDocuments({ unreadManager: { $gt: 0 }, lastMessageAt: { $ne: null } }),
      ChatThread.distinct("section", { lastMessageAt: { $ne: null }, section: { $ne: "" } }), // for the Section filter
    ]);
    res.set("Cache-Control", "no-store");
    res.status(200).json({
      counts: { withManager, unread },
      sections: sections.filter(Boolean).sort(),
      chats: threads.map((t) => {
        const s = cm.student(t);
        return threadView(t, "staff", { closed: cm.closed(t), batchTime: cm.batch(t), studentPhone: (s && s.phone) || "" });
      }),
    });
  } catch (e) {
    console.error("chat manager list error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// ---------------------------------------------------------------
// badge  GET /api/chat/unread
// ---------------------------------------------------------------
const unreadCount = async (req, res) => {
  try {
    const u = req.user;
    const side = sideOf(u);
    let count = 0;
    if (side === "student") {
      const list = await ChatThread.find({ student: u._id }).select("unreadStudent").lean();
      count = list.reduce((a, t) => a + (t.unreadStudent || 0), 0);
    } else if (side === "staff") {
      count = await ChatThread.countDocuments({
        lastMessageAt: { $ne: null },
        status: "with_manager", // waiting for the manager (until "Solved")
      });
    } else if (side === "teacher") {
      const me = await User.findById(u._id).select("language mode teacherStage teacherSection").lean();
      if (me && !/^club$/i.test(String(me.teacherSection || ""))) {
        const q = {
          language: normLang(me.language) || "English",
          mode: modeOf(me),
          stage: `stage${stageNo(me.teacherStage)}`,
          unreadTrainer: { $gt: 0 },
        };
        let list = await ChatThread.find(q).select("section").lean();
        const mySec = secKey(me.teacherSection);
        if (q.language === "English" && q.mode === "online" && mySec && mySec !== "none") {
          list = list.filter((t) => !t.section || secKey(t.section) === mySec);
        }
        count = list.length;
      }
    }
    res.set("Cache-Control", "no-store");
    res.status(200).json({ unread: count });
  } catch (e) {
    console.error("chat unread error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// ---------------------------------------------------------------
// access to ONE chat
// ---------------------------------------------------------------
const access = async (req, id) => {
  if (!isId(id)) return { code: 404, message: "Chat not found" };
  const t = await ChatThread.findById(id);
  if (!t) return { code: 404, message: "Chat not found" };
  const u = req.user;
  const side = sideOf(u);
  if (!side) return { code: 403, message: "Not allowed" };
  if (side === "student" && String(t.student) !== String(u._id)) return { code: 403, message: "Not your chat" };
  if (side === "teacher") {
    const me = await User.findById(u._id).select("_id role language mode teacherStage teacherSection").lean();
    if (!me || !(await trainerMay(me, t))) return { code: 403, message: "This student is not in your class" };
  }
  const s = await User.findById(t.student).select("name phone isDropout mode onlineSection englishAccess hindiAccess batchTime englishBatch hindiBatch").lean();
  const closed = !s || !isLive(s, t.language, t.stage);
  return { t, side, student: s, closed };
};

// ---------------------------------------------------------------
// GET /api/chat/:id?before=ISO   → messages (newest page), marks read
// ---------------------------------------------------------------
const getChat = async (req, res) => {
  try {
    const a = await access(req, req.params.id);
    if (a.code) return res.status(a.code).json({ message: a.message });
    const { t, side, student, closed } = a;
    const q = { thread: t._id };
    if (side === "student") q.internal = false; // 🔒 notes / solved are never shown to the student
    const before = req.query.before ? new Date(String(req.query.before)) : null;
    if (before && !isNaN(before)) q.at = { $lt: before };
    const page = await ChatMessage.find(q).sort({ at: -1 }).limit(PAGE + 1).lean();
    const more = page.length > PAGE;
    const msgs = page.slice(0, PAGE).reverse();

    // opened → nothing unread for my side
    const field = side === "student" ? "unreadStudent" : side === "teacher" ? "unreadTrainer" : "unreadManager";
    if (!before && t[field]) await ChatThread.updateOne({ _id: t._id }, { $set: { [field]: 0 } });

    const trainers = await trainersOf(t);
    res.set("Cache-Control", "no-store");
    res.status(200).json({
      chat: threadView(t.toObject(), side, {
        closed,
        canWrite: !closed && !(student && student.isDropout),
        trainerNames: trainers.map((x) => x.name),
        batchTime: (student && stageBatch(student, t.language, t.stage)) || t.batchTime || "",
        ...(side === "staff" && student ? { studentPhone: student.phone || "" } : {}),
        unread: 0,
      }),
      messages: msgs.map((m) => msgView(m, req.user._id)),
      more,
    });
  } catch (e) {
    console.error("chat get error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// ---------------------------------------------------------------
// POST /api/chat/:id/messages  { text, internal? }
// ---------------------------------------------------------------
const send = async (req, res) => {
  try {
    const a = await access(req, req.params.id);
    if (a.code) return res.status(a.code).json({ message: a.message });
    const { t, side, closed } = a;
    if (closed) return res.status(409).json({ message: "This chat is closed (old stage). Write in your current stage chat." });
    const text = String(req.body.text || "").trim().slice(0, MAX_LEN);
    if (!text) return res.status(400).json({ message: "Write a message" });
    const u = req.user;
    const internal = side === "staff" && (req.body.internal === true || req.body.internal === "true");

    if (side === "student") {
      const since = new Date(Date.now() - 86400000);
      const sent = await ChatMessage.countDocuments({ by: u._id, at: { $gte: since } });
      if (sent >= MAX_PER_DAY) return res.status(429).json({ message: "Too many messages today. Please try tomorrow." });
    }

    const msg = await ChatMessage.create({
      thread: t._id,
      role: side === "staff" ? u.role : side,
      by: u._id,
      byName: u.name || "",
      text,
      internal,
      kind: "text",
    });

    // counters + status
    const set = { lastMessageAt: msg.at };
    const inc = {};
    if (!internal) {
      set.lastText = preview(text);
      set.lastFrom = msg.role;
    }
    const trainers = await trainersOf(t);
    const trainerIds = trainers.map((x) => x._id);
    // has the student ever written here? yes → "replied", no → staff started it → "message"
    const studentWrote = side !== "student" && !!(await ChatMessage.exists({ thread: t._id, role: "student" }));
    if (side === "student") {
      inc.unreadTrainer = 1;
      if (t.status === "with_manager") inc.unreadManager = 1;
      if (t.status === "solved") set.status = "open"; // wrote again → open again (staff see it)
      notify(trainerIds, `💬 ${u.name || "Student"} • ${classLabel(t)}`, text, t);
      if (t.status === "with_manager") {
        const mgrs = await managersFor(t.mode);
        notify(mgrs.map((m) => m._id), `💬 ${u.name || "Student"} (with you)`, text, t);
      }
    } else if (side === "teacher") {
      inc.unreadStudent = 1;
      // trainer wrote first (e.g. "why didn't you join today?") → "message", else "replied"
      notify([t.student], studentWrote ? "💬 Your trainer replied" : "💬 Message from your trainer", `${u.name || "Trainer"}: ${text}`, t);
    } else {
      // manager / admin
      if (internal) {
        inc.unreadTrainer = 1;
        notify(trainerIds, `📝 Note from ${u.name || "manager"} • ${t.studentName}`, text, t);
      } else {
        inc.unreadStudent = 1;
        inc.unreadTrainer = 1;
        notify([t.student], studentWrote ? "💬 Manager replied" : "💬 Message from the manager", `${u.name || "Manager"}: ${text}`, t);
      }
    }
    await ChatThread.updateOne({ _id: t._id }, { $set: set, ...(Object.keys(inc).length ? { $inc: inc } : {}) });
    emit(req, [t.student, ...trainerIds], t);
    res.status(201).json({ success: true, message: msgView(msg.toObject(), u._id) });
  } catch (e) {
    console.error("chat send error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// ---------------------------------------------------------------
// POST /api/chat/:id/escalate { note }   trainer → manager
// ---------------------------------------------------------------
const escalate = async (req, res) => {
  try {
    const a = await access(req, req.params.id);
    if (a.code) return res.status(a.code).json({ message: a.message });
    const { t, side, closed } = a;
    if (side !== "teacher" && side !== "staff") return res.status(403).json({ message: "Trainers only" });
    if (closed) return res.status(409).json({ message: "This chat is closed (old stage)." });
    if (t.status === "with_manager") return res.status(200).json({ success: true, message: "Already with the manager." });
    const u = req.user;
    const note = String(req.body.note || "").trim().slice(0, 500);
    const msg = await ChatMessage.create({
      thread: t._id,
      role: "system",
      by: u._id,
      byName: u.name || "",
      text: note ? `Sent to manager: ${note}` : "Sent to manager",
      internal: true,
      kind: "escalated",
    });
    await ChatThread.updateOne(
      { _id: t._id },
      {
        $set: { status: "with_manager", escalatedByName: u.name || "", escalatedAt: msg.at, lastMessageAt: msg.at },
        $inc: { unreadManager: 1 },
      }
    );
    const mgrs = await managersFor(t.mode);
    notify(
      mgrs.map((m) => m._id),
      `📨 ${u.name || "Trainer"} sent a chat to you`,
      `${t.studentName} • ${classLabel(t)}${note ? ` — ${note}` : ""}`,
      t
    );
    const trainers = await trainersOf(t);
    emit(req, trainers.map((x) => x._id), t);
    res.status(200).json({ success: true, message: "Sent to the manager. You'll see their reply here." });
  } catch (e) {
    console.error("chat escalate error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// ---------------------------------------------------------------
// POST /api/chat/:id/solve { note }   manager / admin
//   trainer sees "Solved by …" + the note. The student is NOT told.
// ---------------------------------------------------------------
const solve = async (req, res) => {
  try {
    const a = await access(req, req.params.id);
    if (a.code) return res.status(a.code).json({ message: a.message });
    const { t, side } = a;
    if (side !== "staff") return res.status(403).json({ message: "Managers only" });
    const u = req.user;
    const note = String(req.body.note || "").trim().slice(0, 500);
    const msg = await ChatMessage.create({
      thread: t._id,
      role: "system",
      by: u._id,
      byName: u.name || "",
      text: note ? `Solved: ${note}` : "Solved",
      internal: true,
      kind: "solved",
    });
    await ChatThread.updateOne(
      { _id: t._id },
      {
        $set: { status: "solved", solvedByName: u.name || "", solvedAt: msg.at, lastMessageAt: msg.at, unreadManager: 0 },
        $inc: { unreadTrainer: 1 },
      }
    );
    const trainers = await trainersOf(t);
    notify(
      trainers.map((x) => x._id),
      `✅ Solved by ${u.name || "manager"}`,
      `${t.studentName}${note ? ` — ${note}` : ""}`,
      t
    );
    emit(req, trainers.map((x) => x._id), t);
    res.status(200).json({ success: true, message: "Marked as solved. The trainer can see it." });
  } catch (e) {
    console.error("chat solve error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// ---------------------------------------------------------------
// old app (request form) → also put it in the chat so nothing is lost
// ---------------------------------------------------------------
const mirrorRequest = async (student, { language, stage, text }) => {
  try {
    const u = await User.findById(student._id || student).lean();
    if (!u || !text) return;
    const t = await ChatThread.findOneAndUpdate(
      { student: u._id, language, stage },
      {
        $set: { studentName: u.name || "", mode: modeOf(u), section: sectionFor(u, language), batchTime: stageBatch(u, language, stage) || "" },
        $setOnInsert: { student: u._id, language, stage },
      },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
    );
    const msg = await ChatMessage.create({ thread: t._id, role: "student", by: u._id, byName: u.name || "", text: String(text).slice(0, MAX_LEN) });
    await ChatThread.updateOne(
      { _id: t._id },
      { $set: { lastMessageAt: msg.at, lastText: preview(text), lastFrom: "student" }, $inc: { unreadTrainer: 1 } }
    );
  } catch (e) {
    console.warn("chat mirror:", e.message);
  }
};

// ===============================================================
// ✉️ STAFF START A CHAT  (trainer / manager writes first)
//   e.g. "You didn't join today's class — is everything OK?"
//   The student needs NO app update: it is the same stage chat
//   the student app already shows (+ a notification).
// ===============================================================

/** the trainer's class: language + stage (+ section for online English) */
const teacherClass = (u) => {
  const n = stageNo(u.teacherStage);
  if (!n || /^club$/i.test(String(u.teacherSection || ""))) return null;
  return { language: normLang(u.language) || "English", stage: `stage${n}`, mode: modeOf(u) };
};

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---------------------------------------------------------------
// GET /api/chat/people?q=&language=&stage=&mode=&section=&notJoined=1
//   trainer → only the students of HIS class (same rule as the chat itself)
//   manager / admin → every active student (filters)
// ---------------------------------------------------------------
const people = async (req, res) => {
  try {
    const u = req.user;
    const side = sideOf(u);
    if (side !== "teacher" && side !== "staff") return res.status(403).json({ message: "Staff only" });
    const q = String(req.query.q || "").trim().slice(0, 40);

    let language, stage, mode;
    if (side === "teacher") {
      const me = await User.findById(u._id).lean();
      const cls = me && teacherClass(me);
      if (!cls) return res.json({ students: [], note: "No class assigned to you" });
      ({ language, mode } = cls);
      stage = cls.stage;
    } else {
      language = normLang(req.query.language);
      stage = STAGES.includes(String(req.query.stage)) ? String(req.query.stage) : null;
      const m = String(req.query.mode || "").toLowerCase();
      mode = m === "online" || m === "offline" ? m : null;
    }

    const langs = language ? [language] : LANGS;
    const filter = { role: "student", isDropout: { $ne: true } };
    if (mode) filter.mode = mode === "online" ? { $in: ["online", null] } : mode; // no mode saved = online
    if (q) {
      const rx = new RegExp(escapeRe(q), "i");
      filter.$or = side === "staff" ? [{ name: rx }, { phone: rx }] : [{ name: rx }];
    }
    // students live in a matching stage (Hindi trainer: any Hindi stage → merged stages are checked below)
    const stageOr = [];
    for (const L of langs) {
      const acc = fields(L).access;
      if (stage && !(side === "teacher" && L === "Hindi")) stageOr.push({ [`${acc}.${stage}`]: true });
      else for (const st of STAGES) stageOr.push({ [`${acc}.${st}`]: true });
    }
    filter.$and = [{ $or: stageOr }];

    const users = await User.find(filter)
      .select("name phone mode onlineSection isDropout englishAccess hindiAccess batchTime englishBatch hindiBatch")
      .sort({ name: 1 })
      .limit(side === "teacher" ? 400 : 300)
      .lean();

    // one row per (student, language, stage) the caller may message
    const trainerCache = new Map();
    const mayTeach = async (row) => {
      if (side !== "teacher") return true;
      const key = `${row.mode}|${row.language}|${row.stage}|${row.section}`;
      if (!trainerCache.has(key)) trainerCache.set(key, await trainersOf(row));
      return trainerCache.get(key).some((t) => String(t._id) === String(u._id));
    };
    const wantSection = side === "staff" ? secKey(req.query.section) : "";

    const rows = [];
    for (const s of users) {
      for (const L of langs) {
        for (const st of STAGES) {
          if (!isLive(s, L, st)) continue;
          if (stage && side === "staff" && st !== stage) continue;
          const row = { mode: modeOf(s), language: L, stage: st, section: sectionFor(s, L) };
          if (wantSection && secKey(row.section) !== wantSection) continue;
          if (!(await mayTeach(row))) continue;
          rows.push({ s, ...row, batchTime: stageBatch(s, L, st) || "" });
        }
      }
      if (rows.length >= 200) break;
    }

    // existing chats + did they join today's class?
    const ids = [...new Set(rows.map((r) => r.s._id))];
    const today = dateKey();
    const Attendance = require("../../Models/attendance");
    const [threads, att] = await Promise.all([
      ChatThread.find({ student: { $in: ids } }).select("student language stage lastMessageAt lastText unreadTrainer unreadManager").lean(),
      Attendance.find({ userId: { $in: ids }, date: today }).select("userId language stage status firstJoinAt").lean(),
    ]);
    const tKey = (id, L, st) => `${id}|${L}|${st}`;
    const tMap = new Map(threads.map((t) => [tKey(t.student, t.language, t.stage), t]));
    const joined = new Set(
      att.filter((a) => a.firstJoinAt || a.status !== "Absent").map((a) => tKey(a.userId, a.language || "English", a.stage))
    );

    let students = rows.map((r) => {
      const t = tMap.get(tKey(r.s._id, r.language, r.stage));
      return {
        studentId: String(r.s._id),
        name: r.s.name || "Student",
        ...(side === "staff" ? { phone: r.s.phone || "" } : {}), // 🔒 trainers never see phone numbers
        language: r.language,
        stage: r.stage,
        mode: r.mode,
        section: r.section,
        batchTime: r.batchTime,
        classLabel: classLabel(r),
        joinedToday: joined.has(tKey(r.s._id, r.language, r.stage)),
        chatId: t && t.lastMessageAt ? String(t._id) : null,
        lastText: t && t.lastMessageAt ? t.lastText || "" : "",
      };
    });
    if (String(req.query.notJoined || "") === "1") students = students.filter((x) => !x.joinedToday);
    res.set("Cache-Control", "no-store");
    res.json({ students, today });
  } catch (e) {
    console.error("chat people error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// ---------------------------------------------------------------
// POST /api/chat/start { studentId, language, stage }
//   → the student's chat for that class (created if needed). Then the
//     app opens it and the first message goes through /:id/messages.
// ---------------------------------------------------------------
const start = async (req, res) => {
  try {
    const u = req.user;
    const side = sideOf(u);
    if (side !== "teacher" && side !== "staff") return res.status(403).json({ message: "Staff only" });
    const { studentId } = req.body || {};
    if (!isId(studentId)) return res.status(400).json({ message: "Choose a student" });
    const s = await User.findById(studentId).lean();
    if (!s || s.role !== "student") return res.status(404).json({ message: "Student not found" });
    if (s.isDropout) return res.status(409).json({ message: "This student's classes are paused." });

    let language = normLang(req.body.language);
    let stage = STAGES.includes(String(req.body.stage)) ? String(req.body.stage) : null;
    if (side === "teacher") {
      const me = await User.findById(u._id).lean();
      const cls = me && teacherClass(me);
      if (!cls) return res.status(403).json({ message: "No class assigned to you" });
      language = language || cls.language;
    }
    // stage not given → the student's current stage in that language
    if (!language || !stage) {
      const found = [];
      for (const L of language ? [language] : LANGS) for (const st of STAGES) if (isLive(s, L, st)) found.push([L, st]);
      if (!found.length) return res.status(409).json({ message: "This student has no active class." });
      [language, stage] = found[0];
    }
    if (!isLive(s, language, stage)) return res.status(409).json({ message: "The student is not in this class now." });

    const snap = { studentName: s.name || "", mode: modeOf(s), section: sectionFor(s, language), batchTime: stageBatch(s, language, stage) || "" };
    if (side === "teacher" && !(await trainerMay(u, { ...snap, language, stage }))) {
      return res.status(403).json({ message: "This student is not in your class." });
    }
    const t = await ChatThread.findOneAndUpdate(
      { student: s._id, language, stage },
      { $set: snap, $setOnInsert: { student: s._id, language, stage } },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
    ).lean();
    const v = threadView(t, side, {
      closed: false,
      batchTime: snap.batchTime,
      ...(side === "staff" ? { studentPhone: s.phone || "" } : {}),
    });
    res.status(200).json({ chat: v });
  } catch (e) {
    console.error("chat start error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

module.exports = {
  people,
  start,
  mine,
  trainerList,
  managerList,
  unreadCount,
  getChat,
  send,
  escalate,
  solve,
  mirrorRequest,
  _internal: { currentThreads, classLabel },
};
