// =====================================================
// 📚 OPEN EARLIER STAGES' STUDY MATERIAL  (admin / manager)
//
// Old students who were put straight into Stage 3 (before promotions existed)
// have Stage 1 and 2 material locked. This marks every stage BELOW the
// student's current stage as "finished" → its study material opens in the app.
//   • live class / attendance stay only in the current stage (nothing else changes)
//   • works with the app already on phones (the app reads the same profile fields)
//
//   GET  /api/admin/material-access/preview           → how many students would get material
//   POST /api/admin/material-access/open-earlier      { userId? }  (no userId = every student)
// =====================================================
const User = require("../../Models/users");
const sa = require("../../utils/stageAccess");
const userCache = require("../../utils/userCache");
const { isValidId } = require("../../utils/normalize");

const LANGS = ["English", "Hindi"];

/** what would change for one student → { set, opened: ["English Stage 1", …] } or null */
const plan = (s) => {
  const set = {};
  const opened = [];
  for (const language of LANGS) {
    const f = sa.fields(language);
    const before = sa.plain(s[f.done]);
    const copy = { [f.access]: s[f.access], [f.done]: s[f.done] };
    if (!sa.fillDoneUpTo(copy, language)) continue; // no stage at all in this language
    const after = copy[f.done];
    const newly = sa.STAGES.filter((st) => after[st] && !before[st]);
    if (!newly.length) continue;
    set[f.done] = after;
    opened.push(...newly.map((st) => `${language} ${st.replace("stage", "Stage ")}`));
  }
  return opened.length ? { set, opened } : null;
};

const STUDENT_FIELDS = "name englishAccess englishDone hindiAccess hindiDone isDropout";

// GET /api/admin/material-access/preview
// 📲 tell the student's phone LIVE → material unlocks / locks without refreshing
//    (the student app already listens to "permissions_updated" → refreshes profile)
const tellStudent = (req, userId, extra = {}) => {
  try {
    if (req.io && userId) req.io.to(String(userId)).emit("permissions_updated", { reason: "material", at: Date.now(), ...extra });
  } catch (_) {}
};

const preview = async (req, res) => {
  try {
    let students = 0;
    let stages = 0;
    const sample = [];
    const cursor = User.find({ role: "student" }).select(STUDENT_FIELDS).lean().cursor();
    for await (const s of cursor) {
      const p = plan(s);
      if (!p) continue;
      students += 1;
      stages += p.opened.length;
      if (sample.length < 5) sample.push({ name: s.name || "Student", opened: p.opened });
    }
    res.status(200).json({ success: true, students, stages, sample });
  } catch (e) {
    console.error("Material access preview error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// POST /api/admin/material-access/open-earlier { userId? }
const openEarlier = async (req, res) => {
  try {
    const userId = req.body && req.body.userId ? String(req.body.userId) : "";
    if (userId && !isValidId(userId)) return res.status(400).json({ message: "Invalid student" });

    const q = { role: "student" };
    if (userId) q._id = userId;
    let ops = [];
    let students = 0;
    let stages = 0;
    let opened = [];
    const flush = async () => {
      if (ops.length) await User.bulkWrite(ops, { ordered: false });
      ops = [];
    };
    const changedIds = [];
    const cursor = User.find(q).select(STUDENT_FIELDS).lean().cursor();
    for await (const s of cursor) {
      const p = plan(s);
      if (!p) continue;
      ops.push({ updateOne: { filter: { _id: s._id }, update: { $set: p.set } } });
      changedIds.push(String(s._id));
      students += 1;
      stages += p.opened.length;
      if (userId) opened = p.opened;
      if (ops.length >= 500) await flush();
    }
    await flush();
    if (students) (userId ? userCache.forget(userId) : userCache.clearAll());
    // 📲 every student who got new material sees it at once
    for (const id of changedIds) tellStudent(req, id, { open: true, opened: userId ? opened : undefined });

    const message = students
      ? userId
        ? `Opened: ${opened.join(", ")}`
        : `Opened earlier stages' material for ${students} student${students === 1 ? "" : "s"}`
      : userId
        ? "Nothing to open — every earlier stage is already open"
        : "Nothing to open — every student already has their earlier stages";
    res.status(200).json({ success: true, students, stages, opened, message });
  } catch (e) {
    console.error("Material access open error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// POST /api/admin/material-access/set { userId, language, stage, open }
//   one stage's material ON (open: true) or OFF for one student.
//   A stage that is the student's CURRENT (live) stage already has its material → not changed here.
const setStage = async (req, res) => {
  try {
    const userId = String((req.body && req.body.userId) || "");
    if (!isValidId(userId)) return res.status(400).json({ message: "Invalid student" });
    const language = String(req.body.language || "").toLowerCase() === "hindi" ? "Hindi" : String(req.body.language || "").toLowerCase() === "english" ? "English" : "";
    if (!language) return res.status(400).json({ message: "Choose English or Hindi" });
    const stage = String(req.body.stage || "").toLowerCase().replace(/\s+/g, "");
    if (!sa.STAGES.includes(stage)) return res.status(400).json({ message: "Choose a stage 1 – 7" });
    const open = req.body.open === true || req.body.open === "true";

    const f = sa.fields(language);
    const s = await User.findOne({ _id: userId, role: "student" }).select(`name ${f.access} ${f.done}`).lean();
    if (!s) return res.status(404).json({ message: "Student not found" });
    const label = `${language} ${stage.replace("stage", "Stage ")}`;
    if (sa.plain(s[f.access])[stage]) {
      return res.status(200).json({ success: true, changed: false, message: `${label} is ${s.name || "the student"}'s live class — material is already open` });
    }
    await User.updateOne({ _id: userId }, { $set: { [`${f.done}.${stage}`]: open } });
    userCache.forget(userId);
    tellStudent(req, userId, { language, stage, open, label }); // 📲 live on the student's phone
    res.status(200).json({
      success: true,
      changed: true,
      message: open ? `${label} material opened for ${s.name || "the student"}` : `${label} material locked for ${s.name || "the student"}`,
    });
  } catch (e) {
    console.error("Material access set error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

module.exports = { preview, openEarlier, setStage, _internal: { plan } };
