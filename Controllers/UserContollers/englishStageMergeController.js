// =====================================================
// 🔀 ENGLISH STAGE MERGE  (online + offline)
//
// Example: the English Stage 2 trainer is absent today.
//   Admin merges Stage 2 → Stage 1 (Online). Until someone unmerges:
//   • ONLINE: Stage 2 students join Stage 1's live class of THEIR OWN stream
//     (Stage 2 • E2 → Stage 1 • E2). A stream merge on Stage 1 still applies
//     on top (Stage 1 E2 merged into E1 → they land in Stage 1 E1).
//     Students already sitting in class are moved automatically (same app).
//   • OFFLINE: Stage 2 students sit in Stage 1's classroom — Stage 1's trainer
//     sees them in the class list. On a rain day (offline → online) they join
//     Stage 1's online room.
//   • Attendance and practice are still saved under Stage 2 (their own stage).
//   Admin unmerges (or Stage 2's trainer taps "I'm back") → back to Stage 2.
//
// Separate from the Hindi stage merge (same table, language = "English").
// Active merges are kept in memory for 5 s → 2,000 students joining = ~1 DB read.
// =====================================================
const StageMerge = require("../../Models/stageMerge");
const User = require("../../Models/users");
const { normStage, isValidId, ADMIN_ROLES } = require("../../utils/normalize");

const LANGUAGE = "English";
const MODES = ["online", "offline"];
const STAGES = ["stage1", "stage2", "stage3", "stage4", "stage5", "stage6", "stage7"];
const stageName = (s) => `Stage ${String(s || "").replace(/[^0-9]/g, "")}`;
const cleanMode = (m) => (String(m || "").toLowerCase() === "offline" ? "offline" : "online");
/** where the host class runs (online / offline) — usually the same as the guests' mode */
const hostModeOf = (m) => (m.hostMode ? cleanMode(m.hostMode) : cleanMode(m.mode));
const SECTIONS = ["A", "B", "C", "D", "E"];
const streamLabel = (sec) => (SECTIONS.includes(sec) ? `E${SECTIONS.indexOf(sec) + 1}` : "");
/** "Stage 1" / "Stage 1 • E2 (online)" */
const hostLabel = (m) =>
  `${stageName(m.hostStage)}${hostModeOf(m) !== cleanMode(m.mode) ? ` • ${streamLabel(m.hostSection) || "online"} (online)` : ""}`;
const isAdminUser = (u) => !!u && ADMIN_ROLES.includes(u.role);

// ---------- memory cache ----------
let cache = null; // { at, rows }
const CACHE_MS = 5000;
const activeMerges = async () => {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.rows;
  const rows = await StageMerge.find({ language: LANGUAGE, isActive: true }).lean();
  cache = { at: Date.now(), rows };
  return rows;
};
const forget = () => {
  cache = null;
};

// ---------- helpers used by other controllers ----------

/** English Stage 2 (online) merged into Stage 1 today? → { stage: "stage1", mergedInto: "stage1", mergeId } */
const effectiveEnglishStage = async (stage, mode = "online") => {
  const st = normStage(stage);
  if (!st) return { stage, mergedInto: null };
  try {
    const m = (await activeMerges()).find((x) => x.guestStage === st && cleanMode(x.mode) === cleanMode(mode));
    if (m) {
      return {
        stage: m.hostStage,
        mergedInto: m.hostStage,
        mergeId: String(m._id),
        hostMode: hostModeOf(m),
        hostSection: hostModeOf(m) === "online" && cleanMode(m.mode) === "offline" ? String(m.hostSection || "A").toUpperCase() : "",
        label: hostLabel(m),
      };
    }
  } catch (e) {
    console.error("English stage merge lookup error (using own stage):", e.message);
  }
  return { stage: st, mergedInto: null };
};

/** Stages merged INTO this host stage for this mode (["stage2","stage3"]) */
const englishGuestStagesOf = async (host, mode = "online") => {
  const h = normStage(host);
  if (!h) return [];
  try {
    // mode = where the HOST class runs (an online room also takes offline stages merged into it)
    return (await activeMerges()).filter((m) => m.hostStage === h && hostModeOf(m) === cleanMode(mode)).map((m) => m.guestStage);
  } catch (_) {
    return [];
  }
};

/**
 * 📣 Tell the apps. The student app already moves students when it gets
 * { language: "English", stage, hostSection, guestSections } for its own stage +
 * section → we send one message per guest stage with every stream listed, so
 * every Stage 2 student re-asks the server "which class am I in now?".
 */
const announce = (req, action, hostStage, guestStages, mode) => {
  forget();
  // offline stage ↔ online class → offline students get / lose the "Join online class" card
  try {
    const cm = require("../../utils/classMode");
    cm.invalidate();
    if (req.io && mode === "offline") {
      cm.getModes({ fresh: true })
        .then((m) => {
          const v = (d) => (d ? { active: !!d.active, title: d.title || "", note: d.note || "", stages: d.stages || [], startTime: d.startTime || "", startMinutes: d.startMinutes || 0, sessionKey: d.sessionKey || "", startedAt: d.startedAt, startedByName: d.startedByName || "" } : null);
          req.io.emit("class_mode_update", { at: Date.now(), rain: v(m.rain), assembly: v(m.assembly) });
        })
        .catch(() => {});
    }
  } catch (_) {}
  if (!req.io) return;
  const all = ["A", "B", "C", "D", "E"];
  for (const g of guestStages) {
    req.io.emit("merge_updated", {
      language: LANGUAGE,
      kind: "stage",
      action,
      mode,
      stage: g,
      hostStage,
      guestStages,
      hostSection: "",
      guestSections: all,
      at: Date.now(),
    });
  }
};

// trainer names + student counts → the admin sees who is affected
const enrich = async (merges) => {
  if (!merges.length) return merges;
  const trainers = await User.find({ role: "teacher", language: LANGUAGE, teacherSection: { $not: /^club$/i } })
    .select("name teacherStage mode")
    .lean();
  const counts = {};
  for (const m of merges) {
    const key = `${m.mode}|${m.guestStage}`;
    if (counts[key] === undefined) {
      counts[key] = await User.countDocuments({ role: "student", isDropout: { $ne: true }, mode: cleanMode(m.mode), [`englishAccess.${m.guestStage}`]: true });
    }
  }
  const trainersFor = (stage, mode) =>
    trainers
      .filter((t) => normStage(t.teacherStage) === stage && cleanMode(t.mode) === cleanMode(mode))
      .map((t) => t.name)
      .filter(Boolean)
      .slice(0, 5)
      .join(", ");
  return merges.map((m) => ({
    ...m,
    mode: cleanMode(m.mode),
    hostName: hostLabel(m),
    hostMode: hostModeOf(m),
    hostSection: m.hostSection || "",
    guestName: stageName(m.guestStage),
    hostTrainer: trainersFor(m.hostStage, m.mode),
    guestTrainer: trainersFor(m.guestStage, m.mode),
    guestStudents: counts[`${m.mode}|${m.guestStage}`] || 0,
  }));
};

const listAll = async () =>
  enrich(await StageMerge.find({ language: LANGUAGE, isActive: true }).sort({ mode: 1, hostStage: 1, guestStage: 1 }).lean());

// GET /api/admin/english-stage-merges   (admin + trainers)
const getEnglishMerges = async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    res.status(200).json({ success: true, merges: await listAll() });
  } catch (e) {
    console.error("Get English stage merges error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// POST /api/admin/merge-english-stages { mode: "online"|"offline", hostStage, guestStages: [...] }
const mergeEnglishStages = async (req, res) => {
  try {
    const mode = cleanMode(req.body.mode);
    const hostStage = normStage(req.body.hostStage);
    // 🌐 offline stage → ONLINE stream (offline Stage 1 joins online Stage 1 • E1)
    const hostMode = mode === "offline" && cleanMode(req.body.hostMode) === "online" ? "online" : mode;
    const hostSection = hostMode === "online" && mode === "offline" ? String(req.body.hostSection || "").toUpperCase() : "";
    if (hostMode !== mode && !SECTIONS.includes(hostSection)) {
      return res.status(400).json({ message: "Choose the online stream (E1 – E5) they join." });
    }
    const raw = Array.isArray(req.body.guestStages) ? req.body.guestStages : [req.body.guestStage];
    // same stage is allowed only offline → online stream (two different classes)
    const guests = [...new Set(raw.map(normStage))].filter((g) => g && (g !== hostStage || hostMode !== mode));
    if (!hostStage) return res.status(400).json({ message: "Choose the stage whose trainer is present." });
    if (!guests.length) return res.status(400).json({ message: "Choose at least one other stage to join it." });

    const active = (await StageMerge.find({ language: LANGUAGE, isActive: true }).lean()).filter((m) => cleanMode(m.mode) === mode);
    // an offline stage joining an online stream never makes a chain in the offline list
    const hostIsGuest = hostMode === mode ? active.find((m) => m.guestStage === hostStage) : null;
    if (hostIsGuest) {
      return res.status(409).json({
        message: `${stageName(hostStage)} (${mode}) is already merged into ${stageName(hostIsGuest.hostStage)}. Unmerge it first, or choose ${stageName(hostIsGuest.hostStage)} as the main class.`,
      });
    }
    for (const g of guests) {
      const hosting = active.filter((m) => m.hostStage === g && hostModeOf(m) === mode).map((m) => stageName(m.guestStage));
      if (hosting.length) return res.status(409).json({ message: `${stageName(g)} (${mode}) is hosting ${hosting.join(", ")} right now. Unmerge those first.` });
    }

    const by = req.user ? { id: req.user._id, name: req.user.name || "" } : null;
    for (const guestStage of guests) {
      await StageMerge.findOneAndUpdate(
        { language: LANGUAGE, mode, guestStage, isActive: true },
        {
          $set: { hostStage, hostMode, hostSection, mergedBy: by ? by.id : null, mergedByName: by ? by.name : "" },
          $setOnInsert: { language: LANGUAGE, mode, guestStage, isActive: true },
        },
        { upsert: true, returnDocument: "after" }
      );
    }
    announce(req, "merged", hostStage, guests, mode);
    res.status(200).json({
      success: true,
      message:
        hostMode !== mode
          ? `Offline ${guests.map(stageName).join(", ")} now ${guests.length > 1 ? "join" : "joins"} ONLINE ${stageName(hostStage)} • ${streamLabel(hostSection)}. Their students see "Join online class".`
          : `${mode === "offline" ? "Offline" : "Online"}: ${guests.map(stageName).join(", ")} now ${guests.length > 1 ? "join" : "joins"} ${stageName(hostStage)}'s English class.`,
      merges: await listAll(),
    });
  } catch (e) {
    console.error("Merge English stages error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// DELETE /api/admin/english-stage-merges/:id   (admin — or the trainer of the guest / host stage: "I'm back")
const cancelEnglishMerge = async (req, res) => {
  try {
    if (!isValidId(req.params.id)) return res.status(400).json({ message: "Invalid id" });
    const merge = await StageMerge.findOne({ _id: req.params.id, language: LANGUAGE }).lean();
    if (!merge) return res.status(200).json({ success: true, message: "Already unmerged" });
    const u = req.user;
    if (!isAdminUser(u)) {
      const mine = normStage(u && u.teacherStage);
      const ok = u && u.role === "teacher" && u.language === LANGUAGE && [merge.guestStage, merge.hostStage].includes(mine);
      if (!ok) return res.status(403).json({ message: "Only the admin or this class's trainer can unmerge." });
    }
    await StageMerge.deleteOne({ _id: merge._id });
    announce(req, "unmerged", merge.hostStage, [merge.guestStage], cleanMode(merge.mode));
    res.status(200).json({ success: true, message: `${stageName(merge.guestStage)} is back in its own class.` });
  } catch (e) {
    console.error("Cancel English stage merge error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// DELETE /api/admin/english-stage-merges?mode=online|offline   (admin) → unmerge all (of that mode)
const cancelAllEnglishMerges = async (req, res) => {
  try {
    const q = { language: LANGUAGE, isActive: true };
    const rows = (await StageMerge.find(q).lean()).filter((r) => !req.query.mode || cleanMode(r.mode) === cleanMode(req.query.mode));
    if (!rows.length) return res.status(200).json({ success: true, message: "Nothing is merged." });
    await StageMerge.deleteMany({ _id: { $in: rows.map((r) => r._id) } });
    const groups = {};
    for (const r of rows) {
      const k = `${cleanMode(r.mode)}|${r.hostStage}`;
      (groups[k] = groups[k] || []).push(r.guestStage);
    }
    for (const [k, guests] of Object.entries(groups)) {
      const [mode, host] = k.split("|");
      announce(req, "unmerged", host, guests, mode);
    }
    res.status(200).json({ success: true, message: "All English stages are back in their own classes." });
  } catch (e) {
    console.error("Cancel all English stage merges error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

module.exports = {
  getEnglishMerges,
  mergeEnglishStages,
  cancelEnglishMerge,
  cancelAllEnglishMerges,
  effectiveEnglishStage,
  englishGuestStagesOf,
  stageName,
  STAGES,
  MODES,
  _internal: { forget, cleanMode, hostModeOf },
};
