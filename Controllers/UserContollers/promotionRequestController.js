// =====================================================
// 📝 TRAINER PROMOTION REQUESTS  →  ✅ ADMIN APPROVES
//
// End of the month the trainer opens "Promotions", sees their own students
// (grouped by class timing) and picks one of 4 for each:
//    ⬆️ Promote · 🔁 Stay back · 🚪 Dropout (reason) · 📞 Need to talk
// Nothing changes for the student until the admin approves.
//
// TRAINER
//   GET  /api/trainer/promotions/students          → my students + what I already sent
//   POST /api/trainer/promotions  { items: [{ userId, decision, reason?, note? }] }
//        decision "clear" → take my pending request back
//
// ADMIN / MANAGER
//   GET  /api/admin/promotion-requests?status=pending&decision=&language=&stage=
//        → grouped per trainer class ("Suresh • English Stage 1 • Stream E2") with
//          stages done, fees, attendance for every student
//   GET  /api/admin/promotion-requests/stream-load?language=English&stage=stage2
//        → how many students each stream (E1…E5) of the next stage already has
//   POST /api/admin/promotion-requests/decide
//        { items: [{ id, action: "approve" | "reject", decision?, toSection? }], note? }
//        promote → next stage (+ stream chosen by admin) · Stage 7 → course completed
//        stay    → nothing changes · dropout → dropout (material Stage 1 … now stays open)
//        talk    → admin may pick the final decision after the call (decision field)
//   POST /api/admin/promotion-requests/note  { id, text }   → manager's call note
// =====================================================
const mongoose = require("mongoose");
const User = require("../../Models/users");
const Attendance = require("../../Models/attendance");
const PromotionRequest = require("../../Models/promotionRequest");
const { normLanguage, normStage, normSection, isValidId, isAll, stageVariants, homeModeQuery } = require("../../utils/normalize");
const { stageBatch } = require("../../utils/batches");
const sa = require("../../utils/stageAccess");
const { guestStagesOf } = require("./hindiStageMergeController");
const { promoteUser } = require("./promotionController");
const { applyDropout, _internal: dropInternal } = require("./dropoutController");
const { istParts } = require("../../utils/time");

const DECISIONS = ["promote", "stay", "dropout", "talk"];
const SECTIONS = ["A", "B", "C", "D", "E"];
const streamName = (sec) => (SECTIONS.includes(sec) ? `Stream E${SECTIONS.indexOf(sec) + 1}` : "");
const stageLabel = (st) => String(st || "").replace("stage", "Stage ");
const monthNow = () => {
  const p = istParts();
  return `${p.year}-${String(p.month).padStart(2, "0")}`;
};
const oid = (id) => new mongoose.Types.ObjectId(String(id));

// ---------------------------------------------------------------------------
// The trainer's own class: which students + which stage is "theirs"
// ---------------------------------------------------------------------------
const trainerClass = async (trainer) => {
  if (!trainer || trainer.role !== "teacher") return { error: "Only class trainers can send promotions", code: 403 };
  if (/^club$/i.test(String(trainer.teacherSection || ""))) {
    return { error: "Promotions are sent by the class trainer, not the club trainer", code: 403 };
  }
  const language = normLanguage(trainer.language) || "English";
  let stage = normStage(trainer.teacherStage);
  if (!stage) return { error: "Your class stage is not set. Ask the admin.", code: 400 };
  // 🪜 Hindi level trainer (profile says Stage 2 / 4 / 6 / 7) → her class is the level class
  if (normLanguage(trainer.language) === "Hindi") {
    const { levelHost, levelsOn } = require("./hindiStageMergeController");
    if (levelsOn()) stage = levelHost(stage);
  }
  const f = sa.fields(language);
  const isHindi = language === "Hindi";
  const section = isHindi ? "None" : normSection(trainer.teacherSection);

  const q = { role: "student", isDropout: { $ne: true } };
  let stages = [stage];
  if (isHindi) {
    // 🔀 Hindi levels: Stage 2 merged into Stage 1 → Stage 1's trainer decides for both
    stages = [stage, ...(await guestStagesOf(stage))];
    q.$or = stages.map((st) => ({ [`${f.access}.${st}`]: true }));
  } else {
    q[`${f.access}.${stage}`] = true;
    // 🔁 converted students stay with their HOME trainer (offline student online for 2 days → offline trainer)
    if (section !== "None") {
      q.onlineSection = section;
      q.$and = [...(q.$and || []), homeModeQuery("online")];
    } else if (trainer.mode === "offline" || trainer.mode === "online") {
      q.$and = [...(q.$and || []), homeModeQuery(trainer.mode)];
    }
  }
  return { language, stage, section, stages, query: q, f };
};

/** the student's own stage inside this trainer's class */
const ownStageIn = (student, cls) => {
  const a = sa.plain(student[cls.f.access]);
  return cls.stages.find((st) => a[st]) || cls.stage;
};

/** attendance % per (user, stage) → Map "userId|stage" → { total, came, percent } */
const attendanceMap = async (pairs, language) => {
  if (!pairs.length) return new Map();
  const ids = [...new Set(pairs.map((p) => String(p.userId)))].map(oid);
  const stages = [...new Set(pairs.map((p) => p.stage))];
  const rows = await Attendance.aggregate([
    { $match: { userId: { $in: ids }, language, stage: { $in: stages.flatMap((s) => stageVariants(s)) } } },
    {
      $group: {
        _id: { u: "$userId", s: "$stage" },
        total: { $sum: 1 },
        came: { $sum: { $cond: [{ $in: ["$status", ["Present", "Late", "Partial"]] }, 1, 0] } },
      },
    },
  ]);
  const out = new Map();
  for (const r of rows) {
    const key = `${r._id.u}|${normStage(r._id.s) || r._id.s}`;
    const prev = out.get(key) || { total: 0, came: 0 };
    prev.total += r.total;
    prev.came += r.came;
    prev.percent = prev.total ? Math.round((prev.came / prev.total) * 100) : 0;
    out.set(key, prev);
  }
  return out;
};

// =====================================================
// TRAINER: GET /trainer/promotions/students?month=2026-12
//   this month → my students to decide + what I sent + what the admin did
//   past month → history only (what I sent that month and what happened)
// =====================================================
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const monthLabel = (m) => {
  const [y, mo] = String(m).split("-").map(Number);
  return `${["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"][mo - 1]} ${y}`;
};
const historyRow = (r) => ({
  id: String(r._id),
  userId: String(r.userId),
  name: r.studentName,
  stage: r.stage,
  stageLabel: stageLabel(r.stage),
  batchTime: r.batchTime,
  decision: r.decision,
  finalDecision: r.finalDecision || "",
  status: r.status, // pending | approved | rejected
  reason: r.reason,
  note: r.note,
  adminNote: r.adminNote,
  toStage: r.toStage,
  toStageLabel: r.toStage === "completed" ? "Course completed 🎓" : stageLabel(r.toStage),
  toStream: streamName(r.toSection),
  decidedByName: r.decidedByName,
  decidedAt: r.decidedAt,
  sentAt: r.updatedAt || r.createdAt,
});

const myStudents = async (req, res) => {
  try {
    const cls = await trainerClass(req.user);
    if (cls.error) return res.status(cls.code).json({ message: cls.error });
    const current = monthNow();
    const month = MONTH_RE.test(String(req.query.month || "")) ? String(req.query.month) : current;
    const isCurrent = month === current;

    const [historyDocs, monthsAgg] = await Promise.all([
      PromotionRequest.find({ trainerId: req.user._id, language: cls.language, month }).sort({ updatedAt: -1 }).limit(2000).lean(),
      PromotionRequest.aggregate([
        { $match: { trainerId: req.user._id } },
        { $group: { _id: "$month", n: { $sum: 1 } } },
      ]),
    ]);
    const months = [...new Set([current, ...monthsAgg.map((m) => m._id).filter((m) => MONTH_RE.test(m))])]
      .sort()
      .reverse()
      .map((m) => ({ month: m, label: monthLabel(m), count: (monthsAgg.find((x) => x._id === m) || {}).n || 0 }));
    const history = historyDocs.map(historyRow);
    const classInfo = {
      language: cls.language,
      stage: cls.stage,
      stages: cls.stages,
      section: cls.section,
      title: [cls.language, stageLabel(cls.stage), streamName(cls.section)].filter(Boolean).join(" • "),
    };

    if (!isCurrent) {
      // 📅 past month: history only
      return res.status(200).json({ month, monthLabel: monthLabel(month), isCurrent, months, class: classInfo, history, batches: [], total: 0 });
    }

    const students = await User.find(cls.query)
      .select(`name mode onlineSection batchTime ${cls.f.access} ${cls.f.done} ${cls.f.batch}`)
      .sort({ name: 1 })
      .limit(1000)
      .lean();

    const pairs = students.map((s) => ({ userId: s._id, stage: ownStageIn(s, cls) }));
    const [att, thisMonth] = await Promise.all([
      attendanceMap(pairs, cls.language),
      students.length
        ? PromotionRequest.find({ userId: { $in: students.map((s) => s._id) }, language: cls.language, month })
            .sort({ updatedAt: -1 })
            .lean()
        : [],
    ]);
    // this month's latest request for the student's CURRENT stage (from any trainer)
    const lastReq = new Map();
    for (const r of thisMonth) {
      const k = `${r.userId}|${r.stage}`;
      if (!lastReq.has(k)) lastReq.set(k, r);
    }

    const byBatch = new Map();
    for (const s of students) {
      const own = ownStageIn(s, cls);
      const batch = stageBatch(s, cls.language, own) || s.batchTime || "No timing";
      const r = lastReq.get(`${s._id}|${own}`) || null;
      const a = att.get(`${s._id}|${own}`) || { total: 0, came: 0, percent: 0 };
      const row = {
        id: String(s._id),
        name: s.name, // 🔒 no phone numbers for trainers
        stage: own,
        stageLabel: stageLabel(own),
        isGuestStage: own !== cls.stage, // Hindi Stage 2 student in the Stage 1 class
        mode: s.mode,
        batchTime: batch,
        attendance: a,
        request: r ? historyRow(r) : null,
      };
      if (!byBatch.has(batch)) byBatch.set(batch, []);
      byBatch.get(batch).push(row);
    }
    const batches = [...byBatch.entries()]
      .sort(([a], [b]) => String(a).localeCompare(String(b)))
      .map(([batchTime, list]) => ({ batchTime, students: list }));

    res.status(200).json({
      month,
      monthLabel: monthLabel(month),
      isCurrent,
      months,
      class: classInfo,
      total: students.length,
      pending: history.filter((h) => h.status === "pending").length,
      batches,
      history, // everything I sent this month (also students who already moved up)
    });
  } catch (error) {
    console.error("Trainer promotions error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// =====================================================
// TRAINER: POST /trainer/promotions
// =====================================================
const submit = async (req, res) => {
  try {
    const cls = await trainerClass(req.user);
    if (cls.error) return res.status(cls.code).json({ message: cls.error });
    const items = Array.isArray(req.body.items) ? req.body.items.slice(0, 500) : [];
    if (!items.length) return res.status(400).json({ message: "Choose at least one student" });

    const ids = [...new Set(items.map((i) => String(i.userId || "")))].filter(isValidId);
    // only students who really are in THIS trainer's class
    const students = await User.find({ ...cls.query, _id: { $in: ids.map(oid) } })
      .select(`name mode onlineSection batchTime ${cls.f.access} ${cls.f.batch}`)
      .lean();
    const byId = new Map(students.map((s) => [String(s._id), s]));

    const saved = [];
    const skipped = [];
    const month = monthNow();
    for (const it of items) {
      const s = byId.get(String(it.userId || ""));
      if (!s) {
        skipped.push({ userId: it.userId, reason: "Not a student of your class" });
        continue;
      }
      const own = ownStageIn(s, cls);
      const decision = String(it.decision || "").toLowerCase();
      const key = { userId: s._id, language: cls.language, stage: own, status: "pending" };
      if (await PromotionRequest.exists({ userId: s._id, language: cls.language, stage: own, month, status: "approved" })) {
        skipped.push({ userId: String(s._id), name: s.name, reason: "Already approved by the admin this month" });
        continue;
      }
      if (decision === "clear") {
        await PromotionRequest.deleteOne(key);
        saved.push({ userId: String(s._id), name: s.name, decision: null });
        continue;
      }
      if (!DECISIONS.includes(decision)) {
        skipped.push({ userId: String(s._id), name: s.name, reason: "Pick Promote, Stay back, Dropout or Need to talk" });
        continue;
      }
      const reason = String(it.reason || "").trim().slice(0, 500);
      if (decision === "dropout" && reason.length < 3) {
        skipped.push({ userId: String(s._id), name: s.name, reason: "Write why the student wants to drop out" });
        continue;
      }
      await PromotionRequest.findOneAndUpdate(
        key,
        {
          $set: {
            trainerId: req.user._id,
            trainerName: req.user.name || "",
            classStage: cls.stage,
            classSection: cls.section,
            month,
            studentName: s.name,
            mode: s.mode,
            section: normSection(s.onlineSection),
            batchTime: stageBatch(s, cls.language, own) || s.batchTime || "",
            decision,
            reason: decision === "dropout" ? reason : "",
            note: String(it.note || "").trim().slice(0, 500),
          },
          $setOnInsert: key,
        },
        { upsert: true, new: true }
      );
      saved.push({ userId: String(s._id), name: s.name, decision });
    }

    if (saved.length && req.io) {
      req.io.to(String(req.user._id)).emit("promotion_update", { sent: saved.length });
      req.io.to("admin_room").emit("promotion_request", {
        trainer: req.user.name || "",
        count: saved.length,
        class: [cls.language, stageLabel(cls.stage), streamName(cls.section)].filter(Boolean).join(" • "),
      });
    }
    res.status(200).json({
      message: saved.length
        ? `${saved.length} sent to the admin${skipped.length ? ` · ${skipped.length} skipped` : ""}`
        : "Nothing was sent",
      saved,
      skipped,
    });
  } catch (error) {
    console.error("Trainer promotions submit error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// =====================================================
// ADMIN: GET /admin/promotion-requests
// =====================================================
const listRequests = async (req, res) => {
  try {
    const status = String(req.query.status || "pending").toLowerCase();
    const filter = {};
    if (status !== "all") filter.status = ["approved", "rejected"].includes(status) ? status : "pending";
    const decision = String(req.query.decision || "").toLowerCase();
    if (DECISIONS.includes(decision)) filter.decision = decision;
    const language = isAll(req.query.language) ? null : normLanguage(req.query.language);
    if (language) filter.language = language;
    const stage = isAll(req.query.stage) ? null : normStage(req.query.stage);
    if (stage) filter.stage = stage;
    // 📅 history tabs (approved / said no) are per month — waiting shows everything still open
    const month = MONTH_RE.test(String(req.query.month || "")) ? String(req.query.month) : null;
    if (month && status !== "pending") filter.month = month;

    const [rows, counts] = await Promise.all([
      PromotionRequest.find(filter).sort({ createdAt: -1 }).limit(3000).lean(),
      PromotionRequest.aggregate([{ $match: { status: "pending" } }, { $group: { _id: "$decision", n: { $sum: 1 } } }]),
    ]);
    const monthsAgg = await PromotionRequest.aggregate([{ $group: { _id: "$month", n: { $sum: 1 } } }]);
    const months = [...new Set([monthNow(), ...monthsAgg.map((m) => m._id).filter((m) => MONTH_RE.test(m))])]
      .sort()
      .reverse()
      .map((m) => ({ month: m, label: monthLabel(m) }));

    // live student data: stages done, fees, attendance, still in that stage?
    const users = rows.length
      ? await User.find({ _id: { $in: [...new Set(rows.map((r) => String(r.userId)))].map(oid) } })
          .select(
            "name phone mode onlineSection isDropout createdAt feeStatus feeAmountPaid lastFeePaymentDate englishAccess hindiAccess englishDone hindiDone"
          )
          .lean()
      : [];
    const uById = new Map(users.map((u) => [String(u._id), u]));
    const attEn = await attendanceMap(
      rows.filter((r) => r.language === "English").map((r) => ({ userId: r.userId, stage: r.stage })),
      "English"
    );
    const attHi = await attendanceMap(
      rows.filter((r) => r.language === "Hindi").map((r) => ({ userId: r.userId, stage: r.stage })),
      "Hindi"
    );

    const groups = new Map();
    for (const r of rows) {
      const u = uById.get(String(r.userId));
      const f = sa.fields(r.language);
      const done = u ? sa.STAGES.filter((s) => sa.plain(u[f.done])[s]) : [];
      const current = u ? sa.STAGES.filter((s) => sa.plain(u[f.access])[s]) : [];
      const a = (r.language === "Hindi" ? attHi : attEn).get(`${r.userId}|${r.stage}`) || { total: 0, came: 0, percent: 0 };
      const row = {
        ...r,
        id: String(r._id),
        next: sa.nextStage(r.stage), // null = Stage 7 → course completed
        student: u
          ? {
              phone: u.phone, // admin / manager only (needed for "need to talk" calls)
              mode: u.mode,
              section: normSection(u.onlineSection),
              joinedAt: u.createdAt,
              isDropout: !!u.isDropout,
              stagesDone: done,
              stagesDoneCount: done.length,
              currentStages: current,
              feeStatus: u.feeStatus,
              feeAmountPaid: u.feeAmountPaid || 0,
              monthsPending: dropInternal.monthsPending(u),
              lastFeePaymentDate: u.lastFeePaymentDate,
            }
          : null,
        attendance: a,
        // student moved / dropped since the trainer sent it → the admin sees it is out of date
        stillInStage: !!u && !u.isDropout && sa.plain(u[f.access])[r.stage],
        talkNotes: r.talkNotes || [],
      };
      const key = `${r.trainerId}|${r.language}|${r.classStage}|${r.classSection}`;
      if (!groups.has(key)) {
        groups.set(key, {
          key,
          trainerId: String(r.trainerId),
          trainerName: r.trainerName,
          language: r.language,
          stage: r.classStage,
          section: r.classSection,
          title: [r.language, stageLabel(r.classStage), streamName(r.classSection)].filter(Boolean).join(" • "),
          counts: { promote: 0, stay: 0, dropout: 0, talk: 0 },
          rows: [],
        });
      }
      const g = groups.get(key);
      g.counts[r.decision] += 1;
      g.rows.push(row);
    }

    const summary = { promote: 0, stay: 0, dropout: 0, talk: 0, total: 0 };
    for (const c of counts) {
      summary[c._id] = c.n;
      summary.total += c.n;
    }
    res.status(200).json({ status, month: month || "", months, summary, groups: [...groups.values()] });
  } catch (error) {
    console.error("List promotion requests error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// =====================================================
// ADMIN: GET /admin/promotion-requests/stream-load?language=English&stage=stage2
// =====================================================
const streamLoad = async (req, res) => {
  try {
    const language = normLanguage(req.query.language) || "English";
    const stage = normStage(req.query.stage);
    if (!stage) return res.status(400).json({ message: "stage is required" });
    const f = sa.fields(language);
    const [rows, trainers] = await Promise.all([
      User.aggregate([
        { $match: { role: "student", isDropout: { $ne: true }, [`${f.access}.${stage}`]: true } },
        { $group: { _id: { mode: "$mode", section: "$onlineSection" }, n: { $sum: 1 } } },
      ]),
      User.find({ role: "teacher", language, teacherStage: stage }).select("name teacherSection mode").lean(),
    ]);
    const streams = SECTIONS.map((sec) => ({
      section: sec,
      name: streamName(sec),
      students: 0,
      trainers: trainers.filter((t) => normSection(t.teacherSection) === sec).map((t) => t.name),
    }));
    let offline = 0;
    let noStream = 0;
    for (const r of rows) {
      const sec = normSection(r._id.section);
      if (r._id.mode === "offline") offline += r.n;
      else if (sec === "None") noStream += r.n;
      else streams[SECTIONS.indexOf(sec)].students += r.n;
    }
    res.status(200).json({ language, stage, streams, offline, noStream });
  } catch (error) {
    console.error("Stream load error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// =====================================================
// ADMIN: POST /admin/promotion-requests/decide
// =====================================================
const decide = async (req, res) => {
  try {
    const items = Array.isArray(req.body.items) ? req.body.items.slice(0, 500) : [];
    if (!items.length) return res.status(400).json({ message: "Choose at least one request" });
    const adminNote = String(req.body.note || "").trim().slice(0, 500);
    const by = (req.user && req.user.name) || "";

    const results = [];
    const trainersTold = [];
    for (const it of items) {
      const id = String(it.id || "");
      const out = { id, ok: false };
      results.push(out);
      if (!isValidId(id)) {
        out.reason = "Invalid id";
        continue;
      }
      const r = await PromotionRequest.findById(id);
      if (!r || r.status !== "pending") {
        out.reason = "Already decided";
        continue;
      }
      out.name = r.studentName;
      if (r.trainerId) trainersTold.push(String(r.trainerId));
      const action = String(it.action || "approve").toLowerCase();

      if (action === "reject") {
        Object.assign(r, { status: "rejected", adminNote, decidedByName: by, decidedAt: new Date() });
        await r.save();
        out.ok = true;
        out.result = "rejected";
        continue;
      }

      // after a "need to talk" call the admin picks what really happens
      const wanted = String(it.decision || "").toLowerCase();
      const final = DECISIONS.includes(wanted) ? wanted : r.decision;
      const user = await User.findById(r.userId);
      if (!user || user.role !== "student") {
        out.reason = "Student not found";
        continue;
      }
      const f = sa.fields(r.language);
      if (user.isDropout || !sa.plain(user[f.access])[r.stage]) {
        out.reason = `${user.name} is no longer in ${r.language} ${stageLabel(r.stage)}`;
        continue;
      }

      if (final === "promote") {
        const p = await promoteUser(req, user, r.language, r.stage, { toSection: it.toSection });
        if (p.error) {
          out.reason = p.error;
          continue;
        }
        r.toStage = p.to || "completed";
        r.toSection = p.to && r.language === "English" && user.mode === "online" ? normSection(user.onlineSection) : "";
        out.result = p.to ? `${stageLabel(p.to)}${r.toSection && r.toSection !== "None" ? " • " + streamName(r.toSection) : ""}` : "Course completed 🎓";
      } else if (final === "dropout") {
        const reason = String(it.reason || r.reason || "").trim();
        if (reason.length < 3) {
          out.reason = "Write the dropout reason";
          continue;
        }
        await applyDropout(req, user, {
          language: r.language,
          stage: r.stage,
          reason,
          reasonType: "Trainer review",
          via: `Trainer ${r.trainerName} (promotion review)`,
        });
        out.result = "Dropout";
      } else {
        // stay back / talk done with no change → student keeps the same stage
        out.result = final === "stay" ? `Stays in ${stageLabel(r.stage)}` : "Talked — no change";
      }

      Object.assign(r, { status: "approved", finalDecision: final, adminNote, decidedByName: by, decidedAt: new Date() });
      await r.save();
      out.ok = true;
    }

    const ok = results.filter((x) => x.ok).length;
    if (ok && req.io) {
      req.io.to("admin_room").emit("promotion_request", { decided: ok });
      // 🔔 the trainer's Promotions screen updates by itself ("Approved ✓")
      for (const t of new Set(trainersTold)) req.io.to(t).emit("promotion_update", { decided: true });
    }
    res.status(200).json({
      message: ok ? `${ok} done${results.length - ok ? ` · ${results.length - ok} skipped` : ""}` : "Nothing was changed",
      results,
    });
  } catch (error) {
    console.error("Decide promotion requests error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// =====================================================
// ADMIN: POST /admin/promotion-requests/note  (manager's call note)
// =====================================================
const addNote = async (req, res) => {
  try {
    const { id } = req.body;
    const text = String(req.body.text || "").trim();
    if (!isValidId(id)) return res.status(400).json({ message: "Invalid id" });
    if (!text) return res.status(400).json({ message: "Write a note" });
    const r = await PromotionRequest.findByIdAndUpdate(
      id,
      { $push: { talkNotes: { text: text.slice(0, 1000), byName: (req.user && req.user.name) || "" } } },
      { new: true }
    ).lean();
    if (!r) return res.status(404).json({ message: "Not found" });
    res.status(200).json({ message: "Note saved", talkNotes: r.talkNotes });
  } catch (error) {
    console.error("Promotion note error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

module.exports = { myStudents, submit, listRequests, streamLoad, decide, addNote, _internal: { trainerClass, ownStageIn } };
