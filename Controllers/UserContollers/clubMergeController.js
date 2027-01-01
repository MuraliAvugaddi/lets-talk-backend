// =====================================================
// 🗣 CLUB MERGE — a club trainer is absent → that club joins another club
//
//   GET    /api/club-merges                       active club merges
//   POST   /api/club-merges   { language, hostStage, guestStages: ["stage1", …] }
//   DELETE /api/club-merges/:id                   unmerge one (admin, or the guest club's trainer "I'm back")
//   DELETE /api/club-merges                       unmerge all
//
// Joining (streamController.prepareClub + rtcController.mayJoin):
//   • a Stage 1 club member taps Join → goes to the Stage 2 club room
//   • the Stage 1 club trainer taps Start → "merged" → may join Stage 2's club to help
//   • club attendance is still saved in the student's own club (Stage 1)
// =====================================================
const ClubMerge = require("../../Models/clubMerge");
const club = require("../../utils/club");
const { normLanguage, normStage, isValidId, ADMIN_ROLES } = require("../../utils/normalize");

const label = (language, stage) => club.clubLabel(language, stage);

/** where this club meets today: { stage, mergedInto, mergeId } */
const effectiveClubStage = async (language, stage) => {
  const m = await ClubMerge.findOne({ language, guestStage: stage, isActive: true }).lean();
  return m ? { stage: m.hostStage, mergedInto: m.hostStage, mergeId: String(m._id) } : { stage, mergedInto: null };
};

/** clubs sitting in this host club today */
const clubGuestStagesOf = async (language, hostStage) =>
  (await ClubMerge.find({ language, hostStage, isActive: true }).select("guestStage").lean()).map((m) => m.guestStage);

const row = (m) => ({
  _id: m._id,
  language: m.language,
  hostStage: m.hostStage,
  guestStage: m.guestStage,
  hostLabel: label(m.language, m.hostStage),
  guestLabel: label(m.language, m.guestStage),
  mergedByName: m.mergedByName || "",
  createdAt: m.createdAt,
});

const announce = (req, payload) => {
  if (!req.io) return;
  req.io.emit("club_merge_updated", payload); // students on the club screen / in the room
  req.io.to("admin_room").emit("club_merge_updated", payload);
};

const list = async (req, res, next) => {
  try {
    const rows = await ClubMerge.find({ isActive: true }).sort({ createdAt: -1 }).lean();
    res.json({ merges: rows.map(row) });
  } catch (e) {
    next(e);
  }
};

const create = async (req, res, next) => {
  try {
    const language = normLanguage(req.body.language) || "English";
    const hostStage = normStage(req.body.hostStage);
    const guests = [...new Set((Array.isArray(req.body.guestStages) ? req.body.guestStages : [req.body.guestStage]).map(normStage))].filter(
      Boolean
    );
    if (!hostStage || !club.isClubStage(hostStage)) return res.status(400).json({ message: "Pick the club with the trainer present" });
    if (!guests.length) return res.status(400).json({ message: "Pick the club(s) whose trainer is absent" });
    if (guests.includes(hostStage)) return res.status(400).json({ message: "A club can't be merged into itself" });
    if (guests.some((g) => !club.isClubStage(g))) return res.status(400).json({ message: "Clubs are Stage 1 to Stage 7 only" });
    const active = await ClubMerge.find({ language, isActive: true }).lean();
    if (active.some((m) => m.guestStage === hostStage)) {
      return res.status(409).json({ message: `${label(language, hostStage)} is itself merged into another club today` });
    }
    const busy = guests.filter((g) => active.some((m) => m.guestStage === g || m.hostStage === g));
    if (busy.length) {
      return res.status(409).json({ message: `${busy.map((g) => label(language, g)).join(", ")} is already in a merge. Unmerge it first.` });
    }
    const made = await ClubMerge.insertMany(
      guests.map((g) => ({ language, hostStage, guestStage: g, mergedByName: req.user.name || "" }))
    );
    announce(req, { action: "merged", language, hostStage, guestStages: guests });
    res.status(201).json({
      message: `${guests.map((g) => label(language, g)).join(", ")} → ${label(language, hostStage)} ✅`,
      merges: made.map((m) => row(m.toObject())),
    });
  } catch (e) {
    next(e);
  }
};

const cancel = async (req, res, next) => {
  try {
    if (!isValidId(req.params.id)) return res.status(400).json({ message: "Bad id" });
    const m = await ClubMerge.findOne({ _id: req.params.id, isActive: true });
    if (!m) return res.status(404).json({ message: "This merge has already ended" });
    // admin / manager — or the guest club's own trainer ("I'm back")
    const u = req.user;
    const own =
      u.role === "teacher" &&
      club.isClubTrainer(u) &&
      (normLanguage(u.language) || "English") === m.language &&
      normStage(u.teacherStage) === m.guestStage;
    if (!ADMIN_ROLES.includes(u.role) && !own) return res.status(403).json({ message: "Only the admin or that club's trainer can unmerge" });
    m.isActive = false;
    m.endedAt = new Date();
    m.endedByName = u.name || "";
    await m.save();
    announce(req, { action: "unmerged", language: m.language, hostStage: m.hostStage, guestStages: [m.guestStage] });
    res.json({ message: `${label(m.language, m.guestStage)} is back in its own club` });
  } catch (e) {
    next(e);
  }
};

const cancelAll = async (req, res, next) => {
  try {
    const rows = await ClubMerge.find({ isActive: true }).lean();
    await ClubMerge.updateMany({ isActive: true }, { $set: { isActive: false, endedAt: new Date(), endedByName: req.user.name || "" } });
    for (const m of rows) announce(req, { action: "unmerged", language: m.language, hostStage: m.hostStage, guestStages: [m.guestStage] });
    res.json({ message: rows.length ? `Unmerged ${rows.length} club${rows.length === 1 ? "" : "s"}` : "No club merges" });
  } catch (e) {
    next(e);
  }
};

module.exports = { list, create, cancel, cancelAll, effectiveClubStage, clubGuestStagesOf };
