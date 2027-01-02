// =====================================================
// 👤 ONE-BY-ONE (1on1) CLASSES — admin + trainer API
//
// MANAGER
//   GET    /api/admin/one-to-one                 1on1 trainers, each with his students + slots
//   GET    /api/admin/one-to-one/search?q=       find online students (name / phone) to add
//   PUT    /api/admin/one-to-one/student/:id     { trainerId, start:"05:30", end:"07:00" }  give / change 1on1
//   DELETE /api/admin/one-to-one/student/:id     back to the normal stream class
// TRAINER (1on1 trainer)
//   GET    /api/trainer/one-to-one               my 1on1 students today: slot, stage, now / later / done,
//                                                attendance today
// The class itself: POST /api/rtc/prepare-call (streamController) — the server picks the room.
// =====================================================
const User = require("../../Models/users");
const Attendance = require("../../Models/attendance");
const one = require("../../utils/oneToOne");
const { isValidId, escapeRegex } = require("../../utils/normalize");
const { dateKey, legacyDateVariants, istMinutesOfDay } = require("../../utils/time");

const STUDENT_FIELDS = "name phone mode language englishAccess hindiAccess oneToOne onlineSection feeStatus";

/** row of a 1on1 student for the apps (phone only for the manager) */
const studentRow = (s, { withPhone = false, mins = istMinutesOfDay() } = {}) => {
  const o = s.oneToOne || {};
  const stage = one.studentStage(s, o.language);
  return {
    _id: s._id,
    name: s.name,
    ...(withPhone ? { phone: s.phone } : {}),
    language: o.language,
    stage,
    stageLabel: stage ? stage.replace("stage", "Stage ") : "No stage",
    trainerId: o.trainerId,
    trainerName: o.trainerName || "",
    start: o.start,
    end: o.end,
    slot: one.slotLabel(o),
    state: one.slotState(o, mins), // now | later | done
    feeStatus: s.feeStatus || "unpaid",
  };
};

const emitChange = (req, studentId) => {
  if (!req.io) return;
  req.io.to(String(studentId)).emit("permissions_updated", { oneToOne: true });
  req.io.to("admin_room").emit("student_update", { userId: String(studentId) });
};

// ───────────────────────── MANAGER ─────────────────────────

const overview = async (req, res, next) => {
  try {
    const mins = istMinutesOfDay();
    const [trainers, students] = await Promise.all([
      User.find({ role: "teacher", teacherSection: { $regex: "^(onetoone|one|1:1)$", $options: "i" } })
        .select("name language mode")
        .lean(),
      User.find({ role: "student", "oneToOne.on": true }).select(STUDENT_FIELDS).lean(),
    ]);
    const byTrainer = new Map();
    for (const s of students) {
      const k = String(s.oneToOne.trainerId);
      if (!byTrainer.has(k)) byTrainer.set(k, []);
      byTrainer.get(k).push(studentRow(s, { withPhone: true, mins }));
    }
    const list = trainers
      .map((t) => {
        const mine = (byTrainer.get(String(t._id)) || []).sort((a, b) => (one.toMins(a.start) || 0) - (one.toMins(b.start) || 0));
        return { _id: t._id, name: t.name, language: t.language || "English", students: mine, count: mine.length };
      })
      .sort((a, b) => a.language.localeCompare(b.language) || a.name.localeCompare(b.name));
    res.json({ trainers: list, totalStudents: students.length });
  } catch (e) {
    next(e);
  }
};

const search = async (req, res, next) => {
  try {
    const q = String(req.query.q || "").trim();
    if (q.length < 2) return res.json({ students: [] });
    const rx = new RegExp(escapeRegex(q), "i");
    const list = await User.find({ role: "student", $or: [{ name: rx }, { phone: rx }] })
      .select(STUDENT_FIELDS)
      .limit(25)
      .lean();
    res.json({
      students: list.map((s) => ({
        _id: s._id,
        name: s.name,
        phone: s.phone,
        mode: s.mode || "online",
        englishStage: one.studentStage(s, "English"),
        hindiStage: one.studentStage(s, "Hindi"),
        oneToOne: s.oneToOne && s.oneToOne.on ? studentRow(s) : null,
      })),
    });
  } catch (e) {
    next(e);
  }
};

const assign = async (req, res, next) => {
  try {
    if (!isValidId(req.params.id) || !isValidId(req.body.trainerId)) return res.status(400).json({ message: "Pick a student and a trainer" });
    const [student, trainer] = await Promise.all([
      User.findById(req.params.id).select(STUDENT_FIELDS + " role"),
      User.findById(req.body.trainerId).select("name role teacherSection language").lean(),
    ]);
    if (!student || student.role !== "student") return res.status(404).json({ message: "Student not found" });
    if (!one.isOneTrainer(trainer)) return res.status(400).json({ message: "This trainer is not a 1on1 trainer" });
    if (student.mode === "offline") return res.status(400).json({ message: "1on1 classes are online only — make the student Online first" });
    const language = trainer.language === "Hindi" ? "Hindi" : "English";
    if (!one.studentStage(student, language))
      return res.status(400).json({ message: `Give ${student.name} a ${language} stage first (stage access)` });
    const start = one.cleanTime(req.body.start);
    const end = one.cleanTime(req.body.end);
    if (!start || !end) return res.status(400).json({ message: "Pick the start and end time" });
    if (one.toMins(end) <= one.toMins(start)) return res.status(400).json({ message: "End time must be after start time" });
    // 🕐 Raju can't have two students at the same time
    const others = await User.find({
      role: "student",
      _id: { $ne: student._id },
      "oneToOne.on": true,
      "oneToOne.trainerId": trainer._id,
    })
      .select("name oneToOne")
      .lean();
    const clash = others.find((o) => one.overlaps({ start, end }, o.oneToOne));
    if (clash)
      return res.status(409).json({
        message: `${trainer.name} already has ${clash.name} at ${one.slotLabel(clash.oneToOne)}. Pick another time.`,
      });
    student.oneToOne = { on: true, language, trainerId: trainer._id, trainerName: trainer.name, start, end };
    await student.save();
    emitChange(req, student._id);
    res.json({
      message: `${student.name} → 1on1 with ${trainer.name} • ${one.slotLabel(student.oneToOne)}`,
      student: studentRow(student.toObject(), { withPhone: true }),
    });
  } catch (e) {
    next(e);
  }
};

const unassign = async (req, res, next) => {
  try {
    if (!isValidId(req.params.id)) return res.status(400).json({ message: "Bad id" });
    const s = await User.findById(req.params.id).select("name role oneToOne");
    if (!s || s.role !== "student") return res.status(404).json({ message: "Student not found" });
    s.oneToOne = { on: false, language: "English", trainerId: null, trainerName: "", start: "", end: "" };
    await s.save();
    emitChange(req, s._id);
    res.json({ message: `${s.name} is back in the normal class` });
  } catch (e) {
    next(e);
  }
};

// ───────────────────────── TRAINER ─────────────────────────

const mine = async (req, res, next) => {
  try {
    if (!one.isOneTrainer(req.user)) return res.json({ oneToOne: false, students: [] });
    const mins = istMinutesOfDay();
    const students = await User.find({ role: "student", "oneToOne.on": true, "oneToOne.trainerId": req.user._id })
      .select(STUDENT_FIELDS)
      .lean();
    const today = dateKey();
    const records = students.length
      ? await Attendance.find({ userId: { $in: students.map((s) => s._id) }, date: { $in: legacyDateVariants(today) } })
          .select("userId language status arrivalStatus firstJoinAt joinTime lateByMinutes totalMinutesSpent")
          .lean()
      : [];
    const rows = one
      .pickNow(students, mins)
      .sorted.map((s) => {
        const r = records.find((x) => String(x.userId) === String(s._id) && x.language === s.oneToOne.language);
        return {
          ...studentRow(s, { mins }), // 🔒 no phone numbers for trainers
          today: r
            ? {
                status: r.arrivalStatus && r.arrivalStatus !== "Absent" ? r.arrivalStatus : r.status,
                joinedAt: r.firstJoinAt || null,
                inClassNow: !!r.joinTime,
                lateByMinutes: r.lateByMinutes || 0,
              }
            : null,
        };
      });
    const now = rows.find((r) => r.state === "now") || null;
    const next = rows.find((r) => r.state === "later") || null;
    res.json({ oneToOne: true, students: rows, nowId: now ? now._id : null, nextId: next ? next._id : null });
  } catch (e) {
    next(e);
  }
};

module.exports = { overview, search, assign, unassign, mine, _internal: { studentRow } };
