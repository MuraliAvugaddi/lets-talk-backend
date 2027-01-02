// =====================================================
// 👨‍🏫 WHICH TRAINER TEACHES THIS CLASS?
// class = language + stage + mode (+ stream for English online)
//   English online  → English|stage2|online|A      (Stream E1)
//   English offline → English|stage2|offline|
//   Hindi           → Hindi|stage2|online|         (Hindi is online, no stream)
// Club trainers and 1on1 trainers are not class trainers. A two-shift trainer
// teaches his stage in BOTH modes (online stream + offline).
// Used by the Dropouts report ("Stage 2 • Ravi → 4 dropped").
// =====================================================
const User = require("../Models/users");

const keyOf = (language, stage, mode, section) => {
  const lang = String(language).toLowerCase() === "hindi" ? "Hindi" : "English";
  if (lang === "Hindi") return `Hindi|${stage}|online|`;
  if (String(mode).toLowerCase() === "offline") return `English|${stage}|offline|`;
  const sec = String(section || "").trim().toUpperCase();
  return `English|${stage}|online|${["A", "B", "C", "D", "E"].includes(sec) ? sec : ""}`;
};

/** Map classKey → [{ _id, name }] of the trainers teaching it now */
const trainerMap = async () => {
  const list = await User.find({ role: "teacher" }).select("name language teacherStage teacherSection mode twoShift").lean();
  const map = new Map();
  const add = (k, t) => {
    if (!map.has(k)) map.set(k, []);
    if (!map.get(k).some((x) => String(x._id) === String(t._id))) map.get(k).push({ _id: t._id, name: t.name });
  };
  for (const t of list) {
    const sec = String(t.teacherSection || "").toLowerCase();
    if (sec === "club" || sec === "onetoone") continue;
    add(keyOf(t.language, t.teacherStage, t.mode, t.teacherSection), t);
    if (t.twoShift && t.twoShift.on) {
      add(keyOf(t.language, t.teacherStage, "online", t.twoShift.section), t);
      add(keyOf(t.language, t.teacherStage, "offline", ""), t);
    }
  }
  return map;
};

/** the trainer of one student's class (1on1 student → his 1on1 trainer) */
const trainerOfStudent = async (user, language, stage, map = null) => {
  const o = user && user.oneToOne;
  if (o && o.on && String(o.language).toLowerCase() === String(language).toLowerCase()) {
    return { _id: o.trainerId, name: o.trainerName || "" };
  }
  const m = map || (await trainerMap());
  const list = m.get(keyOf(language, stage, user.mode, user.onlineSection)) || [];
  return list.length ? { _id: list[0]._id, name: list.map((t) => t.name).join(" / ") } : null;
};

module.exports = { keyOf, trainerMap, trainerOfStudent };
