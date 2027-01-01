// =====================================================
// 🗣 CLUBS — extra practice rooms, 7 per language (14 in total)
//
//   English Club Stage 1 … 7, Hindi Club Stage 1 … 7
//   • ONLY students who were GIVEN ACCESS see / join a club. A trainer or the
//     admin / manager gives access ("this student needs more practice") and
//     picks the club stage (1–7). The student gets a notification.
//     Without access the student does not even see the club.
//   • Online + offline students of every section / timing can be in one club
//   • One club trainer per club (a trainer account with Section = "Club")
//   • The club is open only while its trainer is live. The club trainer can
//     start it ANY TIME (no timings). Optional limit: CLUB_HOURS in the env.
//   • Club trainer attendance = normal trainer attendance, always "Present"
//     (never late — the club has no class timing)
//   • Separate attendance (ClubAttendance) — no batch timing, join any time
//
// Room name: club_english_stage3_20261128_c1   (one per club per day)
// Optional time limit in the server env:  CLUB_HOURS=05:00-12:00,15:00-20:00
// (not set = the club can be started any time)
// =====================================================
const { dateKey, istMinutesOfDay, parseClockToMinutes } = require("./time");
const { normLanguage, normStage } = require("./normalize");

const CLUB_SECTION = "Club";
const CLUB_STAGES = ["stage1", "stage2", "stage3", "stage4", "stage5", "stage6", "stage7"];
const isClubStage = (stage) => CLUB_STAGES.includes(normStage(stage));

const isClubSection = (v) => String(v || "").trim().toLowerCase() === "club";
const isClubTrainer = (u) => !!u && u.role === "teacher" && isClubSection(u.teacherSection);

// ---------- hours ----------
const fmt = (mins) => {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
};

const parseHours = (text) => {
  const out = [];
  for (const part of String(text || "").split(",")) {
    const [a, b] = part.split("-");
    const from = parseClockToMinutes(String(a || "").trim());
    const to = parseClockToMinutes(String(b || "").trim());
    if (Number.isFinite(from) && Number.isFinite(to) && to > from) out.push({ from, to });
  }
  return out;
};

// default = no limit (any time). Set CLUB_HOURS only if you want a limit.
const HOURS = parseHours(process.env.CLUB_HOURS || "");
const anyTime = () => HOURS.length === 0;

const hoursText = () => (anyTime() ? "Any time" : HOURS.map((h) => `${fmt(h.from)} – ${fmt(h.to)}`).join(" and "));
const inClubHours = (date = new Date()) => {
  if (anyTime()) return true;
  const mins = istMinutesOfDay(date);
  return HOURS.some((h) => mins >= h.from && mins < h.to);
};

// ---------- rooms ----------
const tag = (date = new Date()) => dateKey(date).split("-").reverse().join(""); // YYYYMMDD (IST)
const clubRoom = (language, stage, date = new Date()) => {
  const lang = normLanguage(language) || "English";
  const st = normStage(stage) || "stage1";
  return `club_${lang.toLowerCase()}_${st}_${tag(date)}_c1`;
};
const isClubRoom = (room) => /^club_(english|hindi)_stage[1-7]_\d{8}_c\d+$/.test(String(room || ""));
const parseClubRoom = (room) => {
  const m = String(room || "").match(/^club_(english|hindi)_(stage[1-7])_(\d{8})_c\d+$/);
  return m ? { language: m[1] === "hindi" ? "Hindi" : "English", stage: m[2], day: m[3] } : null;
};
const clubLabel = (language, stage) =>
  `${normLanguage(language) || "English"} ${String(normStage(stage) || "stage1").replace("stage", "Stage ")} Club`;

module.exports = {
  CLUB_SECTION,
  CLUB_STAGES,
  isClubStage,
  HOURS,
  anyTime,
  isClubSection,
  isClubTrainer,
  hoursText,
  inClubHours,
  clubRoom,
  isClubRoom,
  parseClubRoom,
  clubLabel,
  tag,
};
