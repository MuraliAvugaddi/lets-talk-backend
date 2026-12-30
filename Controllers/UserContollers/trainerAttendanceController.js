// =====================================================
// 📉 TRAINER-WISE STUDENT ATTENDANCE  (admin / manager)
//
// "Ramu • English Stage 1 • Stream E1 → 60% of his students came, 40% absent"
//
//   GET  /api/admin/trainer-attendance?range=today|7d|month&language=English|Hindi
//        → every class trainer with: students, class days, present %, low (<60%) count,
//          today present / absent. Lowest % first.
//   GET  /api/admin/trainer-attendance/:trainerId?range=
//        → that trainer's students: present / absent days, %, last present, today
//   POST /api/admin/trainer-attendance/notify  { trainerId, range, threshold? }
//        → push notification to the trainer: "5 of your students are below 60% — please call them"
//
// How it is counted
//   class days = days in the range on which this class had any attendance (holidays have none)
//   present    = Present / Late / Partial that day (same rule as the promotion screen)
//   absent     = class days − present days
// Read only: nothing in the database is changed (notify only sends a push).
// =====================================================
const mongoose = require("mongoose");
const User = require("../../Models/users");
const Attendance = require("../../Models/attendance");
const { normLanguage, normStage, stageVariants, isValidId } = require("../../utils/normalize");
const { dateKey, normalizeDateKey, legacyDateVariants, istParts } = require("../../utils/time");
const { stageBatch } = require("../../utils/batches");
const push = require("../../utils/push");
const { _internal: promo } = require("./promotionRequestController");

const CAME = ["Present", "Late", "Partial"];
const SECTIONS = ["A", "B", "C", "D", "E"];
const streamName = (sec) => (SECTIONS.includes(sec) ? `Stream E${SECTIONS.indexOf(sec) + 1}` : "");
const stageLabel = (st) => String(st || "").replace("stage", "Stage ");
const oid = (id) => new mongoose.Types.ObjectId(String(id));
const pad = (n) => String(n).padStart(2, "0");

/** 📅 "DD-MM-YYYY" or "DD-MM-YYYY_DD-MM-YYYY" (admin calendar) → day keys, max 92 days, never after today */
const KEY_RE = /^(\d{2})-(\d{2})-(\d{4})$/;
const keyToUtc = (k) => {
  const m = KEY_RE.exec(k);
  return m ? Date.UTC(+m[3], +m[2] - 1, +m[1]) : null;
};
const customRange = (range, today) => {
  const [a, b = a] = String(range).split("_");
  let from = keyToUtc(a);
  let to = keyToUtc(b);
  const max = keyToUtc(today);
  if (from == null || to == null) return null;
  if (from > to) [from, to] = [to, from];
  if (to > max) to = max;
  if (from > to) from = to;
  if ((to - from) / 86400000 > 91) from = to - 91 * 86400000;
  const days = [];
  for (let t = from; t <= to; t += 86400000) {
    const d = new Date(t);
    days.push(`${pad(d.getUTCDate())}-${pad(d.getUTCMonth() + 1)}-${d.getUTCFullYear()}`);
  }
  const short = (k) => {
    const [dd, mm] = k.split("-");
    const n = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return `${+dd} ${n[+mm - 1]}`;
  };
  const label = days.length === 1 ? short(days[0]) : `${short(days[0])} – ${short(days[days.length - 1])}`;
  return { range: String(range), label, days };
};

/** "today" | "7d" | "month" | custom dates → list of "DD-MM-YYYY" keys (IST), oldest first */
const rangeDays = (range) => {
  const today = dateKey();
  if (/^\d{2}-\d{2}-\d{4}/.test(range)) {
    const c = customRange(range, today);
    if (c) return c;
  }
  if (range === "today") return { range: "today", label: "Today", days: [today] };
  if (range === "month") {
    const p = istParts();
    const days = [];
    for (let d = 1; d <= p.day; d++) days.push(`${pad(d)}-${pad(p.month)}-${p.year}`);
    const names = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    return { range: "month", label: `${names[p.month - 1]} ${p.year}`, days };
  }
  const days = [];
  for (let i = 6; i >= 0; i--) days.push(dateKey(new Date(Date.now() - i * 86400000)));
  return { range: "7d", label: "Last 7 days", days };
};

/** "Ramu • English Stage 1 • Stream E1" parts for one trainer */
const classInfo = (t, cls) => ({
  trainerId: String(t._id),
  name: t.name || "Trainer",
  language: cls.language,
  stage: cls.stage,
  stageLabel: stageLabel(cls.stage),
  stages: cls.stages,
  section: cls.section && cls.section !== "None" ? cls.section : "",
  stream: streamName(cls.section),
  mode: cls.language === "Hindi" ? "online" : t.mode === "offline" ? "offline" : "online",
  classLabel: [
    `${cls.language} ${stageLabel(cls.stage)}`,
    cls.stages.length > 1 ? `+ ${cls.stages.slice(1).map(stageLabel).join(", ")}` : "",
    streamName(cls.section),
    cls.language !== "Hindi" && t.mode === "offline" ? "Offline" : "",
  ]
    .filter(Boolean)
    .join(" • "),
});

/** every class trainer (not club trainers) + their students */
const loadClasses = async (language, onlyTrainerId) => {
  const tq = { role: "teacher" };
  if (onlyTrainerId) tq._id = oid(onlyTrainerId);
  const trainers = await User.find(tq).select("name role language teacherStage teacherSection mode").lean();
  const out = [];
  for (const t of trainers) {
    const cls = await promo.trainerClass(t);
    if (cls.error) continue; // club trainer / stage not set
    if (language && cls.language !== language) continue;
    const students = await User.find(cls.query)
      .select("name phone countryCode mode englishAccess hindiAccess englishBatch hindiBatch batchTime onlineSection feeStatus")
      .lean();
    out.push({ trainer: t, cls, students });
  }
  return out;
};

/** "userId|language|stage" → Set of day keys present, and every day the class ran */
const loadRecords = async (classes, days) => {
  const ids = [...new Set(classes.flatMap((c) => c.students.map((s) => String(s._id))))].map(oid);
  if (!ids.length) return [];
  const stages = [...new Set(classes.flatMap((c) => c.cls.stages))].flatMap((s) => stageVariants(s));
  return Attendance.find({
    userId: { $in: ids },
    date: { $in: days.flatMap((d) => legacyDateVariants(d)) },
    stage: { $in: stages },
  })
    .select("userId language stage date status")
    .lean();
};

/** numbers for one trainer's class */
const summarise = (c, records, days, threshold) => {
  const today = dateKey();
  const mine = new Map(c.students.map((s) => [String(s._id), promo.ownStageIn(s, c.cls)]));
  const ran = new Set(); // days this class had any attendance
  const came = new Map(); // userId → Set(days present)
  for (const r of records) {
    const id = String(r.userId);
    if (!mine.has(id) || r.language !== c.cls.language) continue;
    if ((normStage(r.stage) || r.stage) !== mine.get(id)) continue;
    const d = normalizeDateKey(r.date) || r.date;
    ran.add(d);
    if (CAME.includes(r.status)) {
      if (!came.has(id)) came.set(id, new Set());
      came.get(id).add(d);
    }
  }
  const classDays = days.filter((d) => ran.has(d));
  const rows = c.students.map((s) => {
    const id = String(s._id);
    const set = came.get(id) || new Set();
    const present = classDays.filter((d) => set.has(d)).length;
    const absent = classDays.length - present;
    const lastPresent = [...classDays].reverse().find((d) => set.has(d)) || "";
    return {
      userId: id,
      name: s.name || "Student",
      phone: s.phone || "",
      countryCode: s.countryCode || "91",
      stage: mine.get(id),
      stageLabel: stageLabel(mine.get(id)),
      batch: stageBatch(s, c.cls.language, mine.get(id)) || "",
      feeStatus: s.feeStatus || "",
      present,
      absent,
      percent: classDays.length ? Math.round((present / classDays.length) * 100) : null,
      lastPresent,
      today: ran.has(today) ? (set.has(today) ? "present" : "absent") : "no_class",
    };
  });
  const possible = rows.length * classDays.length;
  const presentDays = rows.reduce((a, r) => a + r.present, 0);
  const ranToday = ran.has(today);
  return {
    rows,
    summary: {
      students: rows.length,
      classDays: classDays.length,
      presentDays,
      absentDays: possible - presentDays,
      percent: possible ? Math.round((presentDays / possible) * 100) : null,
      low: rows.filter((r) => r.percent !== null && r.percent < threshold).length,
      todayPresent: ranToday ? rows.filter((r) => r.today === "present").length : null,
      todayAbsent: ranToday ? rows.filter((r) => r.today === "absent").length : null,
    },
  };
};

const threshold = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n <= 100 ? Math.round(n) : 60;
};

// GET /api/admin/trainer-attendance?range=7d&language=
const overview = async (req, res, next) => {
  // ⚠️ SAME address as the "Trainer check-in" screen (GET /admin/trainer-attendance?date=…,
  //    getTrainerAttendance — morning + afternoon, phone, status). This one is only for
  //    "Students by trainer" (?range=7d). Without ?range → hand over to the check-in route
  //    (before: check-in got this data → every trainer "No Phone", "Shift • Absent • not marked").
  if (!req.query.range && typeof next === "function") return next();
  try {
    const r = rangeDays(String(req.query.range || "7d"));
    const language = normLanguage(req.query.language);
    const th = threshold(req.query.threshold);
    const classes = await loadClasses(language);
    const records = await loadRecords(classes, r.days);
    const trainers = classes
      .map((c) => ({ ...classInfo(c.trainer, c.cls), ...summarise(c, records, r.days, th).summary }))
      // lowest attendance first; classes with no class days at the end
      .sort((a, b) => (a.percent === null) - (b.percent === null) || (a.percent ?? 0) - (b.percent ?? 0) || a.name.localeCompare(b.name));
    const all = trainers.reduce(
      (a, t) => ({ students: a.students + t.students, present: a.present + t.presentDays, absent: a.absent + t.absentDays }),
      { students: 0, present: 0, absent: 0 }
    );
    res.set("Cache-Control", "no-store");
    res.status(200).json({
      success: true,
      range: r.range,
      rangeLabel: r.label,
      from: r.days[0],
      to: r.days[r.days.length - 1],
      threshold: th,
      totals: { ...all, percent: all.present + all.absent ? Math.round((all.present / (all.present + all.absent)) * 100) : null },
      trainers,
    });
  } catch (e) {
    console.error("Trainer attendance error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// GET /api/admin/trainer-attendance/:trainerId?range=7d
const trainerDetail = async (req, res) => {
  try {
    if (!isValidId(req.params.trainerId)) return res.status(400).json({ message: "Invalid trainer" });
    const r = rangeDays(String(req.query.range || "7d"));
    const th = threshold(req.query.threshold);
    const [c] = await loadClasses(null, req.params.trainerId);
    if (!c) return res.status(404).json({ message: "Trainer class not found" });
    const records = await loadRecords([c], r.days);
    const { rows, summary } = summarise(c, records, r.days, th);
    rows.sort((a, b) => (a.percent ?? 101) - (b.percent ?? 101) || a.name.localeCompare(b.name));
    res.set("Cache-Control", "no-store");
    res.status(200).json({
      success: true,
      range: r.range,
      rangeLabel: r.label,
      threshold: th,
      trainer: { ...classInfo(c.trainer, c.cls), ...summary },
      students: rows,
    });
  } catch (e) {
    console.error("Trainer attendance detail error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// POST /api/admin/trainer-attendance/notify { trainerId, range, threshold }
const notifyTrainer = async (req, res) => {
  try {
    const trainerId = String(req.body.trainerId || "");
    if (!isValidId(trainerId)) return res.status(400).json({ message: "Invalid trainer" });
    const r = rangeDays(String(req.body.range || "7d"));
    const th = threshold(req.body.threshold);
    const [c] = await loadClasses(null, trainerId);
    if (!c) return res.status(404).json({ message: "Trainer class not found" });
    const records = await loadRecords([c], r.days);
    const { rows } = summarise(c, records, r.days, th);
    const low = rows.filter((x) => x.percent !== null && x.percent < th).sort((a, b) => a.percent - b.percent);
    if (!low.length) return res.status(200).json({ success: true, sent: false, low: 0, message: `No student is below ${th}%` });

    const names = low.slice(0, 6).map((x) => `${x.name} (${x.percent}%)`).join(", ");
    const more = low.length > 6 ? ` and ${low.length - 6} more` : "";
    const by = req.user && req.user.name ? ` — ${req.user.name}` : "";
    const msg = {
      title: `📉 ${low.length} student${low.length === 1 ? "" : "s"} with low attendance`,
      body: `${r.label}: ${names}${more} came less than ${th}%. Please call them and find out why${by}.`,
      data: { click: "home", type: "low_attendance" },
    };
    push.later(() => push.toUsers(c.trainer._id, msg));
    res.status(200).json({ success: true, sent: true, low: low.length, message: `Sent to ${c.trainer.name || "the trainer"}` });
  } catch (e) {
    console.error("Trainer attendance notify error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

module.exports = { overview, trainerDetail, notifyTrainer, _internal: { rangeDays, summarise, threshold } };