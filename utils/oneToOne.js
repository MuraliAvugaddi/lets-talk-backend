// =====================================================
// 👤 ONE-BY-ONE (1on1) CLASSES — online only, English + Hindi
//
// Trainer: teacherSection = "OneToOne" (Raju). He has several 1on1 students,
//   each with his own time slot, any stage:
//     Ramesh  Stage 2 English  05:30 AM – 07:00 AM
//     Lokesh  Stage 5 English  10:00 AM – 12:00 PM
// Student: user.oneToOne = { on, language, trainerId, trainerName, start:"05:30", end:"07:00" }
//   Materials, tests, attendance, promotions = the same as every student of his stage.
//   Only the live class is private: one room per student per day.
// Room: one_<english|hindi>_<studentId>_class_<YYYYMMDD>_<v>  (trainer + that student only)
// =====================================================
const { dateKey, istMinutesOfDay } = require("./time");

const ONE_SECTION = "OneToOne";
const CALL_VERSION = process.env.STREAM_CALL_VERSION || "v3";
const STAGES = ["stage1", "stage2", "stage3", "stage4", "stage5", "stage6", "stage7"];

const isOneSection = (v) => /^(one ?to ?one|one|1:1|1on1|1-1|onebyone)$/i.test(String(v || "").trim());
const isOneTrainer = (u) => !!u && u.role === "teacher" && isOneSection(u.teacherSection);
const isOneStudent = (u, language) => {
  const o = u && u.oneToOne;
  if (!o || !o.on || !o.trainerId) return false;
  return !language || String(o.language).toLowerCase() === String(language).toLowerCase();
};

const pad = (n) => String(n).padStart(2, "0");
/** "5:30" / "05:30" / "5:30 PM" → "05:30" (24 h) or null */
const cleanTime = (v) => {
  const m = String(v || "").trim().toLowerCase().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
  if (!m) return null;
  let h = Number(m[1]);
  const mi = Number(m[2] || 0);
  if (m[3] === "pm" && h < 12) h += 12;
  if (m[3] === "am" && h === 12) h = 0;
  return h > 23 || mi > 59 ? null : `${pad(h)}:${pad(mi)}`;
};
const toMins = (hhmm) => {
  const t = cleanTime(hhmm);
  if (!t) return null;
  const [h, m] = t.split(":").map(Number);
  return h * 60 + m;
};
const label12 = (hhmm) => {
  const t = cleanTime(hhmm);
  if (!t) return "";
  const [h, m] = t.split(":").map(Number);
  return `${pad(h % 12 || 12)}:${pad(m)} ${h < 12 ? "AM" : "PM"}`;
};
/** "05:30 AM - 07:00 AM" (same look as batch timings → attendance reads the start) */
const slotLabel = (o) => (o && o.start ? `${label12(o.start)} - ${label12(o.end)}` : "");

/** the student's current stage in that language (highest stage he has access to) */
const studentStage = (u, language) => {
  const a = (String(language).toLowerCase() === "hindi" ? u.hindiAccess : u.englishAccess) || {};
  const on = STAGES.filter((s) => a[s] === true);
  return on.length ? on[on.length - 1] : "";
};

const today = () => dateKey().split("-").reverse().join(""); // YYYYMMDD
const roomFor = (language, studentId) =>
  `one_${String(language).toLowerCase() === "hindi" ? "hindi" : "english"}_${String(studentId).toLowerCase()}_class_${today()}_${CALL_VERSION}`;
const ROOM_RE = /^one_(english|hindi)_([a-f0-9]{24})_class_/;
const parseRoom = (name) => {
  const m = ROOM_RE.exec(String(name || ""));
  return m ? { language: m[1] === "hindi" ? "Hindi" : "English", studentId: m[2] } : null;
};
const isOneRoom = (name) => !!parseRoom(name);

// may start 20 min early; the slot is "now" until it ends
const EARLY_MIN = 20;
const slotState = (o, mins = istMinutesOfDay()) => {
  const s = toMins(o && o.start);
  const e = toMins(o && o.end);
  if (s === null || e === null) return "none";
  if (mins < s - EARLY_MIN) return "later";
  if (mins <= e) return "now";
  return "done";
};

/** which of the trainer's students is in class now (else null) + who is next */
const pickNow = (students, mins = istMinutesOfDay()) => {
  const sorted = [...students].sort((a, b) => (toMins(a.oneToOne.start) || 0) - (toMins(b.oneToOne.start) || 0));
  const now = sorted.find((s) => slotState(s.oneToOne, mins) === "now") || null;
  const next = sorted.find((s) => slotState(s.oneToOne, mins) === "later") || null;
  return { now, next, sorted };
};

/** two slots of one trainer must not overlap */
const overlaps = (a, b) => {
  const as = toMins(a.start), ae = toMins(a.end), bs = toMins(b.start), be = toMins(b.end);
  return as < be && bs < ae;
};

module.exports = {
  ONE_SECTION,
  isOneSection,
  isOneTrainer,
  isOneStudent,
  cleanTime,
  toMins,
  label12,
  slotLabel,
  studentStage,
  roomFor,
  parseRoom,
  isOneRoom,
  slotState,
  pickNow,
  overlaps,
};
