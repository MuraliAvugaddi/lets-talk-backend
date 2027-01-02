// =====================================================
// 📝 ADMISSIONS + 📜 STUDENT JOURNEY  (owner / manager)
//
//   POST   /api/admin/admissions              { name, phone, education, conversation, englishRating, language, mode }
//   GET    /api/admin/admissions?month=YYYY-MM&managerId=&status=all|joined|waiting&q=
//   PUT    /api/admin/admissions/:id          edit
//   POST   /api/admin/admissions/:id/note     { text }   a later call ("called again, joins Monday")
//   DELETE /api/admin/admissions/:id
//   GET    /api/admin/admissions/report?month=YYYY-MM
//          → per manager: talked / joined (made an account) / came to class / not joined, + day by day
//   GET    /api/admin/students/:id/journey     everything about one student, from the first call:
//          admission talk → account → stages → attendance → fees → tests → promotions / dropout
//
// 🔗 LINK: the account's phone (last 10 digits) = the admission's phone.
//    Linked when the student registers (authController) and again before every list / report
//    (so students who registered earlier, or with the old app, are linked too).
// =====================================================
const mongoose = require("mongoose");
const User = require("../../Models/users");
const Admission = require("../../Models/admission");
const { isValidId, escapeRegex } = require("../../utils/normalize");
const { dateKey, istParts } = require("../../utils/time");

const pad = (n) => String(n).padStart(2, "0");
const phone10 = (v) => String(v || "").replace(/\D/g, "").slice(-10);
const monthOf = (key) => `${key.slice(6, 10)}-${key.slice(3, 5)}`;
const thisMonth = () => {
  const p = istParts();
  return `${p.year}-${pad(p.month)}`;
};
const cleanMonth = (v) => (/^\d{4}-\d{2}$/.test(String(v || "")) ? String(v) : thisMonth());
const clip = (v, n) => String(v || "").trim().slice(0, n);
const LANGS = ["", "English", "Hindi", "Both"];

/** link admissions with no account yet to students who registered with that phone */
const linkPending = async () => {
  const pending = await Admission.find({ userId: null }).select("phone").lean();
  if (!pending.length) return 0;
  const phones = [...new Set(pending.map((a) => a.phone))];
  const users = await User.find({ role: "student", phone: { $in: phones } }).select("phone createdAt").lean();
  let n = 0;
  for (const u of users) {
    const r = await Admission.updateMany({ phone: u.phone, userId: null }, { $set: { userId: u._id, joinedAt: u.createdAt } });
    n += r.modifiedCount || 0;
  }
  return n;
};

/** called right after a student account is created */
const linkUser = async (user) => {
  try {
    if (!user || user.role !== "student" || !user.phone) return;
    await Admission.updateMany(
      { phone: phone10(user.phone), userId: null },
      { $set: { userId: user._id, joinedAt: user.createdAt || new Date() } }
    );
  } catch (e) {
    console.error("admission link:", e.message);
  }
};

/** students who came to at least one class (any stage) */
const cameToClass = async (userIds) => {
  if (!userIds.length) return new Set();
  const ids = await require("../../Models/attendance").distinct("userId", {
    userId: { $in: userIds },
    status: { $in: ["Present", "Late", "Partial"] },
  });
  return new Set(ids.map(String));
};

/** the account was made BEFORE this talk → an existing student, not a new admission */
const wasStudent = (a) =>
  !!(a.userId && a.joinedAt && a.createdAt && new Date(a.joinedAt).getTime() < new Date(a.createdAt).getTime() - 60 * 1000);

const STAGE_KEYS = ["stage1", "stage2", "stage3", "stage4", "stage5", "stage6", "stage7"];
/** short card of an existing student (for "this number is already a student") */
const studentCard = (u) => {
  const st = (m, lang) => STAGE_KEYS.filter((k) => m && m[k] === true).map((k) => `${lang} ${k.replace("stage", "Stage ")}`);
  return {
    _id: u._id,
    name: u.name || "",
    mode: u.mode || "online",
    isDropout: !!u.isDropout,
    joinedAt: u.createdAt || null,
    stages: [...st(u.englishAccess, "English"), ...st(u.hindiAccess, "Hindi")],
  };
};
const STUDENT_CARD_FIELDS = "name mode isDropout createdAt englishAccess hindiAccess";

const row = (a, came = new Set()) => ({
  _id: a._id,
  name: a.name,
  phone: a.phone,
  education: a.education || "",
  conversation: a.conversation || "",
  englishRating: a.englishRating || 0,
  language: a.language || "",
  mode: a.mode || "",
  notes: a.notes || [],
  managerId: a.managerId,
  managerName: a.managerName || "",
  date: a.date,
  createdAt: a.createdAt,
  userId: a.userId || null,
  joined: !!a.userId && !wasStudent(a),
  alreadyStudent: wasStudent(a), // 👤 had an account before this talk (not a new joiner)
  joinedAt: a.joinedAt || null,
  cameToClass: a.userId ? came.has(String(a.userId)) : false,
});

const fields = (body) => {
  const rating = Math.round(Number(body.englishRating) || 0);
  return {
    name: clip(body.name, 80),
    education: clip(body.education, 300),
    conversation: clip(body.conversation, 3000),
    englishRating: Math.min(5, Math.max(0, rating)),
    language: LANGS.includes(body.language) ? body.language : "",
    mode: ["online", "offline"].includes(body.mode) ? body.mode : "",
  };
};

const create = async (req, res, next) => {
  try {
    const f = fields(req.body);
    const phone = phone10(req.body.phone);
    if (f.name.length < 2) return res.status(400).json({ message: "Enter the name" });
    if (phone.length !== 10) return res.status(400).json({ message: "Enter a valid 10-digit phone number" });
    // 🔒 two managers saving the SAME number at the same second → only one goes through
    //    (the "already added?" check below and the save happen under one lock per phone)
    const { acquire, release } = require("../../utils/lock");
    const lockName = `admission:${phone}`;
    if (!(await acquire(lockName, 15 * 1000))) {
      return res.status(409).json({ message: "Someone is saving this number right now — refresh in a moment." });
    }
    try {
      return await createLocked(req, res, f, phone);
    } finally {
      await release(lockName);
    }
  } catch (e) {
    next(e);
  }
};

const createLocked = async (req, res, f, phone) => {
  {
    const old = await Admission.findOne({ phone }).sort({ createdAt: -1 }).lean();
    if (old && req.body.force !== true) {
      return res.status(409).json({
        message: `${old.name} (${phone}) was already added by ${old.managerName || "a manager"} on ${old.date}. Add a note there instead.`,
        existingId: old._id,
      });
    }
    const student = await User.findOne({ role: "student", phone }).select(STUDENT_CARD_FIELDS).lean();
    // 👤 this number is already a student → not a new admission (a dropout coming back = force)
    if (student && req.body.force !== true) {
      return res.status(409).json({
        code: "student_exists",
        message: `${phone} is already a student: ${student.name}. Open the student's journey instead.`,
        student: studentCard(student),
      });
    }
    const today = dateKey();
    const a = await Admission.create({
      ...f,
      phone,
      managerId: req.user._id,
      managerName: req.user.name || "",
      date: today,
      month: monthOf(today),
      userId: student ? student._id : null,
      joinedAt: student ? student.createdAt : null,
    });
    if (req.io) req.io.to("admin_room").emit("admission_update", { id: String(a._id) });
    res.status(201).json({
      message: student ? `Saved ✅ — linked to ${student.name}'s account (re-join talk)` : "Saved ✅",
      admission: row(a.toObject()),
    });
  }
};

/** 🔍 while typing the phone: is it already a student / already talked to? */
const check = async (req, res, next) => {
  try {
    const phone = phone10(req.query.phone);
    if (phone.length !== 10) return res.json({ phone, student: null, admission: null });
    const [u, a] = await Promise.all([
      User.findOne({ role: "student", phone }).select(STUDENT_CARD_FIELDS).lean(),
      Admission.findOne({ phone }).sort({ createdAt: -1 }).lean(),
    ]);
    res.json({ phone, student: u ? studentCard(u) : null, admission: a ? row(a) : null });
  } catch (e) {
    next(e);
  }
};

const list = async (req, res, next) => {
  try {
    await linkPending();
    const month = cleanMonth(req.query.month);
    const q = { month };
    if (isValidId(req.query.managerId)) q.managerId = req.query.managerId;
    if (req.query.status === "joined" || req.query.status === "already") q.userId = { $ne: null };
    if (req.query.status === "waiting") q.userId = null;
    const s = String(req.query.q || "").trim();
    if (s.length >= 2) {
      const rx = new RegExp(escapeRegex(s), "i");
      q.$or = [{ name: rx }, { phone: rx }];
    }
    const rows = await Admission.find(q).sort({ createdAt: -1 }).limit(500).lean();
    const came = await cameToClass(rows.filter((r) => r.userId).map((r) => r.userId));
    let out = rows.map((r) => row(r, came));
    if (req.query.status === "joined") out = out.filter((r) => r.joined);
    if (req.query.status === "already") out = out.filter((r) => r.alreadyStudent);
    res.json({ month, admissions: out });
  } catch (e) {
    next(e);
  }
};

const update = async (req, res, next) => {
  try {
    if (!isValidId(req.params.id)) return res.status(400).json({ message: "Bad id" });
    const a = await Admission.findById(req.params.id);
    if (!a) return res.status(404).json({ message: "Not found" });
    const f = fields({ ...a.toObject(), ...req.body });
    if (f.name.length < 2) return res.status(400).json({ message: "Enter the name" });
    Object.assign(a, f);
    if (req.body.phone !== undefined) {
      const p = phone10(req.body.phone);
      if (p.length !== 10) return res.status(400).json({ message: "Enter a valid 10-digit phone number" });
      if (p !== a.phone) {
        a.phone = p;
        const student = await User.findOne({ role: "student", phone: p }).select("createdAt").lean();
        a.userId = student ? student._id : null;
        a.joinedAt = student ? student.createdAt : null;
      }
    }
    await a.save();
    if (req.io) req.io.to("admin_room").emit("admission_update", { id: String(a._id) });
    res.json({ message: "Saved ✅", admission: row(a.toObject()) });
  } catch (e) {
    next(e);
  }
};

const addNote = async (req, res, next) => {
  try {
    if (!isValidId(req.params.id)) return res.status(400).json({ message: "Bad id" });
    const text = clip(req.body.text, 1000);
    if (!text) return res.status(400).json({ message: "Write the note" });
    const a = await Admission.findByIdAndUpdate(
      req.params.id,
      { $push: { notes: { text, byName: req.user.name || "", at: new Date() } } },
      { new: true }
    ).lean();
    if (!a) return res.status(404).json({ message: "Not found" });
    if (req.io) req.io.to("admin_room").emit("admission_update", { id: String(a._id) });
    res.json({ message: "Note added", admission: row(a) });
  } catch (e) {
    next(e);
  }
};

const remove = async (req, res, next) => {
  try {
    if (!isValidId(req.params.id)) return res.status(400).json({ message: "Bad id" });
    const a = await Admission.findById(req.params.id).select("managerId").lean();
    if (!a) return res.status(404).json({ message: "Not found" });
    // a manager removes only his own; the owner (admin) any
    if (req.user.role !== "admin" && String(a.managerId) !== String(req.user._id)) {
      return res.status(403).json({ message: "Only the manager who added it (or the owner) can remove it" });
    }
    await Admission.deleteOne({ _id: a._id });
    if (req.io) req.io.to("admin_room").emit("admission_update", { id: String(a._id) });
    res.json({ message: "Removed" });
  } catch (e) {
    next(e);
  }
};

const report = async (req, res, next) => {
  try {
    await linkPending();
    const month = cleanMonth(req.query.month);
    const rows = await Admission.find({ month }).select("managerId managerName date userId joinedAt createdAt").lean();
    const came = await cameToClass(rows.filter((r) => r.userId).map((r) => r.userId));
    const blank = () => ({ talked: 0, joined: 0, came: 0, waiting: 0, already: 0 });
    const add = (t, r) => {
      // 👤 already a student before the talk → shown apart, not a new admission
      if (wasStudent(r)) return void t.already++;
      t.talked++;
      if (r.userId) {
        t.joined++;
        if (came.has(String(r.userId))) t.came++;
      } else t.waiting++;
    };
    const totals = blank();
    const byManager = new Map();
    const byDay = new Map();
    for (const r of rows) {
      add(totals, r);
      const k = String(r.managerId);
      if (!byManager.has(k)) byManager.set(k, { managerId: r.managerId, name: r.managerName || "Manager", ...blank() });
      add(byManager.get(k), r);
      if (!byDay.has(r.date)) byDay.set(r.date, { date: r.date, ...blank() });
      add(byDay.get(r.date), r);
    }
    const pct = (t) => ({ ...t, percent: t.talked ? Math.round((t.joined / t.talked) * 100) : 0 });
    const order = (k) => k.split("-").reverse().join("");
    const today = dateKey();
    res.json({
      month,
      totals: pct(totals),
      today: pct(byDay.get(today) || { date: today, ...blank() }),
      managers: [...byManager.values()].map(pct).sort((a, b) => b.talked - a.talked),
      days: [...byDay.values()].map(pct).sort((a, b) => order(b.date).localeCompare(order(a.date))),
    });
  } catch (e) {
    next(e);
  }
};

// ───────────────────────── 📜 STUDENT JOURNEY ─────────────────────────

const STAGES = ["stage1", "stage2", "stage3", "stage4", "stage5", "stage6", "stage7"];
const on = (m) => STAGES.filter((s) => m && m[s] === true);

const journey = async (req, res, next) => {
  try {
    if (!isValidId(req.params.id)) return res.status(400).json({ message: "Bad id" });
    const u = await User.findById(req.params.id).select("-password -sessionToken -fcmTokens").lean();
    if (!u || u.role !== "student") return res.status(404).json({ message: "Student not found" });
    await linkUser(u); // registered with the old app → link now
    const uid = new mongoose.Types.ObjectId(String(u._id));
    const Attendance = require("../../Models/attendance");
    const [admissions, att, fees, results, promotions, dropouts, modeChanges] = await Promise.all([
      Admission.find({ $or: [{ userId: u._id }, { phone: phone10(u.phone) }] }).sort({ createdAt: 1 }).lean(),
      Attendance.aggregate([
        { $match: { userId: uid } },
        {
          $group: {
            _id: { language: "$language", stage: "$stage", status: "$status" },
            n: { $sum: 1 },
            first: { $min: "$createdAt" },
            last: { $max: "$createdAt" },
          },
        },
      ]),
      require("../../Models/feeMonth").find({ student: u._id }).sort({ createdAt: 1 }).lean(),
      require("../../Models/result").find({ userId: u._id }).select("language stage score totalQuestions completedAt").sort({ completedAt: 1 }).lean(),
      require("../../Models/promotionRequest")
        .find({ userId: u._id })
        .select("language stage decision finalDecision status trainerName month reason note createdAt updatedAt")
        .sort({ createdAt: 1 })
        .lean(),
      require("../../Models/dropout").find({ userId: u._id }).sort({ createdAt: 1 }).lean(),
      require("../../Models/modeChange").find({ userId: u._id }).select("from to duration reason changedByName createdAt status").sort({ createdAt: 1 }).lean(),
    ]);

    // attendance per language + stage
    const stageMap = new Map();
    for (const g of att) {
      const k = `${g._id.language || "English"}|${g._id.stage}`;
      if (!stageMap.has(k)) {
        stageMap.set(k, { language: g._id.language || "English", stage: g._id.stage, present: 0, late: 0, partial: 0, absent: 0, first: null, last: null });
      }
      const s = stageMap.get(k);
      const key = String(g._id.status || "Absent").toLowerCase();
      if (key in s) s[key] += g.n;
      if (!s.first || g.first < s.first) s.first = g.first;
      if (!s.last || g.last > s.last) s.last = g.last;
    }
    const attendance = [...stageMap.values()]
      .map((s) => {
        const came = s.present + s.late + s.partial;
        const total = came + s.absent;
        return { ...s, came, total, percent: total ? Math.round((came / total) * 100) : 0 };
      })
      .sort((a, b) => a.language.localeCompare(b.language) || a.stage.localeCompare(b.stage));

    const paidMonths = fees.filter((f) => (f.amountPaid || 0) > 0 || f.status === "paid").length;
    res.json({
      student: {
        _id: u._id,
        name: u.name,
        phone: u.phone,
        mode: u.mode,
        onlineSection: u.onlineSection,
        joinedAt: u.createdAt,
        isDropout: !!u.isDropout,
        feeStatus: u.feeStatus,
        english: { now: on(u.englishAccess), done: on(u.englishDone) },
        hindi: { now: on(u.hindiAccess), done: on(u.hindiDone) },
        oneToOne: u.oneToOne && u.oneToOne.on ? u.oneToOne : null,
      },
      admissions: admissions.map((a) => row(a)),
      attendance,
      fees: {
        months: fees.map((f) => ({
          month: f.monthYear,
          status: f.status,
          due: f.amountDue || 0,
          paid: f.amountPaid || 0,
          payments: (f.payments || []).map((p) => ({ amount: p.amount, at: p.at, language: p.language })),
        })),
        paidMonths,
        totalPaid: fees.reduce((t, f) => t + (f.amountPaid || 0), 0),
      },
      tests: results.map((r) => ({
        language: r.language,
        stage: r.stage,
        score: r.score,
        total: r.totalQuestions,
        percent: r.totalQuestions ? Math.round((r.score / r.totalQuestions) * 100) : 0,
        at: r.completedAt,
      })),
      promotions: promotions.map((p) => ({
        language: p.language,
        stage: p.stage,
        decision: p.finalDecision || p.decision,
        status: p.status,
        trainer: p.trainerName,
        month: p.month,
        reason: p.reason || p.note || "",
        at: p.updatedAt || p.createdAt,
      })),
      dropouts: dropouts.map((d) => ({
        language: d.language,
        stage: d.stage,
        reason: d.reason,
        reasonType: d.reasonType || "",
        via: d.via || "",
        at: d.createdAt,
        status: d.status, // dropped | rejoined
        notes: (d.notes || []).map((n) => ({ text: n.text, byName: n.byName, at: n.at })),
      })),
      modeChanges: modeChanges.map((m) => ({ from: m.from, to: m.to, duration: m.duration, reason: m.reason, by: m.changedByName, at: m.createdAt })),
    });
  } catch (e) {
    next(e);
  }
};

module.exports = { create, check, list, update, addNote, remove, report, journey, linkUser, linkPending, _internal: { phone10, fields, wasStudent, studentCard } };