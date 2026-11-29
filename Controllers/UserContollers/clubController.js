// =====================================================
// 🗣 CLUBS — English Club Stage 1–5 + Hindi Club Stage 1–5
//
//   Only students who were GIVEN ACCESS see a club (no access → no club card).
//
//   Trainer / manager / admin — give or remove access (student gets a notification)
//     POST   /api/clubs/access            { userId, language, stage: "stage1".."stage5", note? }
//     DELETE /api/clubs/access/:userId?language=English
//     GET    /api/clubs/access?language=&stage=&userId=   → who has access
//            (club trainer: only her own club, with each student's class stage)
//     GET    /api/clubs/history?language=&stage=          → given / moved / removed + WHY
//   Removing access needs a reason (e.g. "speaking is good now") → the
//   manager sees it in the history.
//   Student
//     GET  /api/clubs/mine                → the club(s) I was given access to
//   Club trainer (trainer account with Section = "Club")
//     GET  /api/clubs/trainer             → my club, live?, inside trainer hours?, students today
//   Admin / manager
//     GET  /api/clubs/overview            → all 14 clubs: trainer, live, students today
//   Admin / manager / that club's trainer
//     GET  /api/clubs/attendance?date=&language=&stage=
//
//   Starting / joining the club uses the normal class flow:
//     POST /api/rtc/prepare-call  { type: "club", language, stage }
//   Club attendance uses the normal join / sync / leave calls with type "club"
//   (attendanceId comes back as "club_<id>").
// =====================================================
const User = require("../../Models/users");
const ClubAttendance = require("../../Models/clubAttendance");
const ClubAccess = require("../../Models/clubAccess");
const ClubAccessLog = require("../../Models/clubAccessLog");
const lk = require("../../utils/livekit");
const club = require("../../utils/club");
const { dateKey, normalizeDateKey } = require("../../utils/time");
const { normLanguage, normStage, stageVariants, isValidId, ADMIN_ROLES } = require("../../utils/normalize");

const LANGS = ["English", "Hindi"];
const STAGES = club.CLUB_STAGES; // stage1 … stage5
const MAX_SEGMENT_SEC = 3 * 60; // app killed in the club → count at most 3 min for that gap
const ID_PREFIX = "club_";

const isAdmin = (u) => !!u && ADMIN_ROLES.includes(u.role);
const roomLive = async (room) => {
  try {
    return lk.provider() === "livekit" && lk.isConfigured() ? await lk.isRoomLive(room) : false;
  } catch (_) {
    return false;
  }
};

const clubTrainers = (language, stage) =>
  User.find({
    role: "teacher",
    teacherSection: { $regex: /^club$/i },
    language,
    teacherStage: { $in: stageVariants(stage) },
  })
    .select("name")
    .lean();

// ---------------------------------------------------------------------
// 🔑 access — who may see / join which club
// ---------------------------------------------------------------------
/** The club stage this student was given in this language, or null */
const accessStage = async (userId, language) => {
  const lang = normLanguage(language);
  if (!lang || !isValidId(String(userId || ""))) return null;
  const row = await ClubAccess.findOne({ userId, language: lang }).select("stage").lean();
  return row ? row.stage : null;
};

/** May this user join that club? Staff: always. Student: only with access to that club. */
const mayJoinClub = async (user, language, stage) => {
  if (!user) return false;
  if (user.role !== "student") return true;
  if (user.isDropout) return false;
  const own = await accessStage(user._id, language);
  return !!own && own === normStage(stage);
};

/** Student details for the lists: class stage, online / offline, section, phone */
const studentInfo = async (ids) => {
  const list = ids.length
    ? await User.find({ _id: { $in: ids } }).select("phone mode onlineSection englishAccess hindiAccess").lean()
    : [];
  const highest = (m) => {
    const o = m instanceof Map ? Object.fromEntries(m) : m || {};
    for (let n = 7; n >= 1; n--) if (o[`stage${n}`]) return `stage${n}`;
    return "";
  };
  return new Map(
    list.map((u) => [
      String(u._id),
      {
        phone: u.phone || "",
        mode: u.mode === "offline" ? "offline" : "online",
        section: String(u.onlineSection || "").toUpperCase(),
        english: highest(u.englishAccess),
        hindi: highest(u.hindiAccess),
      },
    ])
  );
};

const accessRow = (r, admin, info) => {
  const i = info ? info.get(String(r.userId)) : null;
  return {
  id: String(r._id),
  userId: String(r.userId),
  name: r.userName || "",
  ...(admin && (r.phone || (i && i.phone)) ? { phone: r.phone || i.phone } : {}),
  ...(i
    ? {
        classStage: r.language === "Hindi" ? i.hindi : i.english, // the stage they study in class
        mode: i.mode,
        section: r.language === "English" && i.mode === "online" && i.section !== "NONE" ? i.section : "",
      }
    : {}),
  language: r.language,
  stage: r.stage,
  title: club.clubLabel(r.language, r.stage),
  note: r.note || "",
  grantedBy: r.grantedByName || "",
  grantedByRole: r.grantedByRole || "",
  grantedAt: r.grantedAt,
  };
};

const logAccess = (row) =>
  ClubAccessLog.create({ at: new Date(), ...row }).catch((e) => console.warn("Club log:", e.message));

/** 🔔 tell the club trainer(s) of that club: "new student in your club" */
const tellClubTrainers = async (io, language, stage, text) => {
  try {
    const trainers = await clubTrainers(language, stage);
    if (!trainers.length) return;
    if (io) trainers.forEach((t) => io.to(String(t._id)).emit("club_member", { language, stage, at: Date.now() }));
    const push = require("../../utils/push");
    push.later(() =>
      push.toUsers(
        trainers.map((t) => t._id),
        { title: `🗣 ${club.clubLabel(language, stage)}`, body: text, data: { click: "club", type: "club_member" } }
      )
    );
  } catch (_) {}
};

// POST /api/clubs/access  { userId, language, stage, note? }
const grantAccess = async (req, res) => {
  try {
    const userId = String(req.body.userId || "").trim();
    const language = normLanguage(req.body.language);
    const stage = normStage(req.body.stage);
    if (!isValidId(userId)) return res.status(400).json({ message: "Student is required" });
    if (!language) return res.status(400).json({ message: "Language must be English or Hindi" });
    if (!club.isClubStage(stage)) return res.status(400).json({ message: "Choose a club stage from 1 to 5" });

    const student = await User.findOne({ _id: userId, role: "student" })
      .select("name language englishAccess hindiAccess isDropout")
      .lean();
    if (!student) return res.status(404).json({ message: "Student not found" });
    if (student.isDropout) return res.status(409).json({ message: "This student is a dropout." });

    const by = req.user;
    if (!isAdmin(by)) {
      const me = await User.findById(by._id).select("role language").lean();
      const myLang = normLanguage(me && me.language) || "English";
      if (myLang !== language) {
        return res.status(403).json({ message: `You can give ${myLang} club access only.` });
      }
    }

    const before = await ClubAccess.findOne({ userId, language }).select("stage").lean();
    const row = await ClubAccess.findOneAndUpdate(
      { userId, language },
      {
        $set: {
          userName: student.name || "",
          stage,
          note: String(req.body.note || "").trim().slice(0, 200),
          grantedById: by._id,
          grantedByName: by.name || "",
          grantedByRole: by.role || "",
          grantedAt: new Date(),
        },
      },
      { returnDocument: "after", upsert: true, setDefaultsOnInsert: true }
    ).lean();

    const changed = !before || before.stage !== stage;
    if (changed) {
      require("../../utils/notify").clubAccess(student._id, language, stage, by.name);
      const me = await User.findById(by._id).select("role teacherSection").lean();
      logAccess({
        userId: student._id,
        userName: student.name || "",
        language,
        stage,
        fromStage: before ? before.stage : "",
        action: before ? "moved" : "given",
        reason: String(req.body.note || "").trim().slice(0, 200),
        byId: by._id,
        byName: by.name || "",
        byRole: by.role || "",
        byClubTrainer: club.isClubTrainer(me),
      });
      tellClubTrainers(req.io, language, stage, `New student in your club: ${student.name || "Student"}${by.name ? ` (added by ${by.name})` : ""}`);
    }
    if (req.io) {
      req.io.to(String(student._id)).emit("club_access", { language, stage, access: true, at: Date.now() });
      req.io.to("admin_room").emit("club_access_changed", { userId, language, stage });
    }
    console.log(`🗣 Club access: ${student.name} → ${club.clubLabel(language, stage)} (by ${by.name || by._id})`);
    res.status(200).json({
      success: true,
      message: `${student.name || "Student"} can now join the ${club.clubLabel(language, stage)}.`,
      access: accessRow(row, isAdmin(by), await studentInfo([student._id])),
    });
  } catch (e) {
    console.error("Club access error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// DELETE /api/clubs/access/:userId?language=English
const removeAccess = async (req, res) => {
  try {
    const userId = String(req.params.userId || "").trim();
    const language = normLanguage(req.query.language || (req.body && req.body.language));
    const reason = String(req.query.reason || (req.body && req.body.reason) || "").trim().slice(0, 300);
    if (!isValidId(userId) || !language) return res.status(400).json({ message: "Student and language are required" });
    const admin = isAdmin(req.user);
    const me = await User.findById(req.user._id).select("role language teacherStage teacherSection").lean();
    const clubTrainer = club.isClubTrainer(me);
    if (!admin) {
      if ((normLanguage(me && me.language) || "English") !== language) {
        return res.status(403).json({ message: "Not your language." });
      }
      if (reason.length < 3) return res.status(400).json({ message: "Please write why you are removing the club access." });
    }
    const current = await ClubAccess.findOne({ userId, language }).lean();
    if (current && clubTrainer && current.stage !== normStage(me.teacherStage)) {
      return res.status(403).json({ message: "This student is in another club." });
    }
    const row = current ? await ClubAccess.findOneAndDelete({ _id: current._id }).lean() : null;
    if (row) {
      logAccess({
        userId: row.userId,
        userName: row.userName || "",
        language,
        stage: row.stage,
        action: "removed",
        reason,
        byId: req.user._id,
        byName: req.user.name || "",
        byRole: req.user.role || "",
        byClubTrainer: clubTrainer,
      });
    }
    if (req.io) {
      req.io.to(userId).emit("club_access", { language, access: false, at: Date.now() });
      req.io.to("admin_room").emit("club_access_changed", { userId, language, stage: null });
    }
    res.status(200).json({
      success: true,
      message: row ? `Club access removed for ${row.userName || "the student"}.` : "No club access to remove.",
    });
  } catch (e) {
    console.error("Club access remove error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// GET /api/clubs/access?language=&stage=&userId=
const listAccess = async (req, res) => {
  try {
    const admin = isAdmin(req.user);
    const q = {};
    let language = normLanguage(req.query.language);
    let ownClub = null;
    if (!admin) {
      const me = await User.findById(req.user._id).select("role language teacherStage teacherSection").lean();
      language = normLanguage(me && me.language) || "English"; // trainers: own language only
      if (club.isClubTrainer(me)) ownClub = normStage(me.teacherStage) || "stage1"; // club trainer: own club only
    }
    if (language) q.language = language;
    const stage = normStage(req.query.stage);
    if (ownClub) q.stage = ownClub;
    else if (req.query.stage && club.isClubStage(stage)) q.stage = stage;
    if (req.query.userId && isValidId(String(req.query.userId))) q.userId = req.query.userId;
    const rows = await ClubAccess.find(q).sort({ grantedAt: -1 }).limit(3000).lean();
    const info = await studentInfo(rows.map((r) => r.userId));
    res.set("Cache-Control", "no-store");
    res.status(200).json({ success: true, total: rows.length, rows: rows.map((r) => accessRow(r, admin, info)) });
  } catch (e) {
    console.error("Club access list error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// GET /api/clubs/history?language=&stage=&action=&limit=
//   admin / manager: all clubs • club trainer: own club • trainer: own language
const history = async (req, res) => {
  try {
    const admin = isAdmin(req.user);
    const q = {};
    let language = normLanguage(req.query.language);
    let stage = normStage(req.query.stage);
    if (!admin) {
      const me = await User.findById(req.user._id).select("role language teacherStage teacherSection").lean();
      language = normLanguage(me && me.language) || "English";
      if (club.isClubTrainer(me)) stage = normStage(me.teacherStage) || "stage1";
    }
    if (language) q.language = language;
    if (stage && club.isClubStage(stage)) q.stage = stage;
    if (["given", "moved", "removed"].includes(String(req.query.action || ""))) q.action = req.query.action;
    if (req.query.userId && isValidId(String(req.query.userId))) q.userId = req.query.userId;
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
    const rows = await ClubAccessLog.find(q).sort({ at: -1 }).limit(limit).lean();
    res.set("Cache-Control", "no-store");
    res.status(200).json({
      success: true,
      total: rows.length,
      rows: rows.map((r) => ({
        id: String(r._id),
        userId: String(r.userId),
        name: r.userName || "",
        language: r.language,
        stage: r.stage,
        fromStage: r.fromStage || "",
        title: club.clubLabel(r.language, r.stage || "stage1"),
        action: r.action,
        reason: r.reason || "",
        by: r.byName || "",
        byRole: r.byClubTrainer ? "club trainer" : r.byRole === "teacher" ? "trainer" : r.byRole || "",
        at: r.at,
      })),
    });
  } catch (e) {
    console.error("Club history error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// ---------------------------------------------------------------------
// attendance (called from attendanceController for type "club")
// ---------------------------------------------------------------------
const closeSegment = (r, now) => {
  if (!r.joinTime) return;
  const sec = Math.max(0, Math.min(MAX_SEGMENT_SEC, Math.floor((now - new Date(r.joinTime)) / 1000)));
  r.secondsSpent = (r.secondsSpent || 0) + sec;
  r.totalMinutesSpent = Math.floor(r.secondsSpent / 60);
  r.lastActiveTime = now;
};

/** Student joined their club → open (or reopen) today's club record */
const joinClub = async (req, res, user, { language, stage }) => {
  if (!(await mayJoinClub(user, language, stage))) {
    return res.status(403).json({ message: "This is not your club.", code: "NOT_YOUR_CLUB" });
  }
  const now = new Date();
  const date = dateKey(now);
  let r = await ClubAttendance.findOne({ userId: user._id, language, stage, date });
  if (!r) {
    r = new ClubAttendance({
      userId: user._id,
      userName: user.name || "",
      userPhone: user.phone || "",
      userMode: user.mode || "online",
      section: language === "English" && user.mode !== "offline" ? String(user.onlineSection || "").toUpperCase() : "",
      language,
      stage,
      date,
      firstJoinAt: now,
    });
  } else if (r.joinTime) {
    closeSegment(r, now); // app was killed while in the club
    const last = r.sessions[r.sessions.length - 1];
    if (last && !last.out) last.out = r.lastActiveTime || now;
  }
  r.joinTime = now;
  r.lastActiveTime = now;
  r.joinCount = (r.joinCount || 0) + 1;
  r.sessions.push({ in: now, out: null });
  if (r.sessions.length > 40) r.sessions = r.sessions.slice(-40);
  try {
    await r.save();
  } catch (e) {
    if (e && e.code === 11000) {
      // two taps at the same moment → the other request created it
      r = await ClubAttendance.findOne({ userId: user._id, language, stage, date });
    } else throw e;
  }
  if (req.io) req.io.to("admin_room").emit("attendance_update", { type: "club", userId: String(user._id) });
  return res.status(200).json({
    message: "Club joined",
    club: true,
    attendanceId: `${ID_PREFIX}${r._id}`,
    minutesSpent: r.totalMinutesSpent || 0,
  });
};

const isClubAttendanceId = (id) => String(id || "").startsWith(ID_PREFIX);

const loadClubRecord = async (req, res) => {
  const id = String(req.body.attendanceId || "").slice(ID_PREFIX.length);
  if (!isValidId(id)) {
    res.status(400).json({ message: "Attendance ID required" });
    return null;
  }
  const r = await ClubAttendance.findById(id);
  if (!r) {
    res.status(404).json({ message: "Record not found" });
    return null;
  }
  if (req.user && req.user.role === "student" && String(r.userId) !== String(req.user._id)) {
    res.status(403).json({ message: "Forbidden" });
    return null;
  }
  return r;
};

const syncClub = async (req, res) => {
  const r = await loadClubRecord(req, res);
  if (!r) return;
  const now = new Date();
  if (r.joinTime) {
    closeSegment(r, now);
    r.joinTime = now;
    await r.save();
  }
  res.status(200).json({ minutesSpent: r.totalMinutesSpent || 0, status: "Present" });
};

const leaveClub = async (req, res) => {
  const r = await loadClubRecord(req, res);
  if (!r) return;
  const now = new Date();
  if (r.joinTime) {
    closeSegment(r, now);
    const last = r.sessions[r.sessions.length - 1];
    if (last && !last.out) last.out = now;
    r.joinTime = null;
    r.leaveTime = now;
    await r.save();
  }
  res.status(200).json({ message: "Left the club", minutesSpent: r.totalMinutesSpent || 0 });
};

// ---------------------------------------------------------------------
// GET /api/clubs/mine  (student)
// ---------------------------------------------------------------------
const myClubs = async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select("isDropout").lean();
    if (!user) return res.status(404).json({ message: "User not found" });
    const date = dateKey();
    const clubs = [];
    const grants = user.isDropout ? [] : await ClubAccess.find({ userId: user._id }).lean();
    for (const language of LANGS) {
      const g = grants.find((x) => x.language === language);
      if (!g) continue; // 🔒 no access → this club is not shown at all
      const stage = g.stage;
      const room = club.clubRoom(language, stage);
      const [live, trainers, mine] = await Promise.all([
        roomLive(room),
        clubTrainers(language, stage),
        ClubAttendance.findOne({ userId: user._id, language, stage, date }).select("totalMinutesSpent").lean(),
      ]);
      clubs.push({
        language,
        stage,
        title: club.clubLabel(language, stage),
        room,
        live,
        trainer: trainers.length ? trainers.map((t) => t.name).join(", ") : "",
        hours: club.hoursText(),
        minutesToday: (mine && mine.totalMinutesSpent) || 0,
        grantedBy: g.grantedByName || "",
        grantedAt: g.grantedAt,
      });
    }
    res.set("Cache-Control", "no-store");
    res.status(200).json({ success: true, clubs, hours: club.hoursText() });
  } catch (e) {
    console.error("My clubs error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// ---------------------------------------------------------------------
// GET /api/clubs/trainer  (club trainer)
// ---------------------------------------------------------------------
const trainerClub = async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select("name role language teacherStage teacherSection").lean();
    if (!club.isClubTrainer(user)) {
      return res.status(200).json({ success: true, isClubTrainer: false });
    }
    const language = normLanguage(user.language) || "English";
    const stage = normStage(user.teacherStage) || "stage1";
    const room = club.clubRoom(language, stage);
    const date = dateKey();
    const [live, studentsToday, inRoomNow, members] = await Promise.all([
      roomLive(room),
      ClubAttendance.countDocuments({ date, language, stage }),
      ClubAttendance.countDocuments({ date, language, stage, joinTime: { $ne: null } }),
      ClubAccess.countDocuments({ language, stage }),
    ]);
    res.set("Cache-Control", "no-store");
    res.status(200).json({
      success: true,
      isClubTrainer: true,
      language,
      stage,
      title: club.clubLabel(language, stage),
      room,
      live,
      inHours: club.inClubHours(),
      hours: club.hoursText(),
      studentsToday,
      inRoomNow,
      members, // students who have access to this club
    });
  } catch (e) {
    console.error("Trainer club error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// ---------------------------------------------------------------------
// GET /api/clubs/overview  (admin / manager)
// ---------------------------------------------------------------------
const overview = async (req, res) => {
  try {
    const date = normalizeDateKey(req.query.date) || dateKey();
    const today = date === dateKey();
    const [trainers, counts, members] = await Promise.all([
      User.find({ role: "teacher", teacherSection: { $regex: /^club$/i } }).select("name language teacherStage").lean(),
      ClubAttendance.aggregate([
        { $match: { date } },
        {
          $group: {
            _id: { language: "$language", stage: "$stage" },
            students: { $sum: 1 },
            minutes: { $sum: "$totalMinutesSpent" },
            now: { $sum: { $cond: [{ $ne: ["$joinTime", null] }, 1, 0] } },
          },
        },
      ]),
      ClubAccess.aggregate([{ $group: { _id: { language: "$language", stage: "$stage" }, n: { $sum: 1 } } }]),
    ]);
    const memberCount = (l, s) => (members.find((m) => m._id.language === l && m._id.stage === s) || {}).n || 0;
    const count = (l, s) => counts.find((c) => c._id.language === l && c._id.stage === s) || {};
    const clubs = [];
    for (const language of LANGS) {
      for (const stage of STAGES) {
        const names = trainers
          .filter((t) => (normLanguage(t.language) || "English") === language && normStage(t.teacherStage) === stage)
          .map((t) => t.name);
        const c = count(language, stage);
        const room = club.clubRoom(language, stage);
        clubs.push({
          language,
          stage,
          title: club.clubLabel(language, stage),
          trainer: names.join(", "),
          room,
          live: today ? await roomLive(room) : false,
          studentsToday: c.students || 0,
          inRoomNow: today ? c.now || 0 : 0,
          minutes: c.minutes || 0,
          members: memberCount(language, stage),
        });
      }
    }
    res.set("Cache-Control", "no-store");
    res.status(200).json({ success: true, date, hours: club.hoursText(), clubs });
  } catch (e) {
    console.error("Club overview error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// ---------------------------------------------------------------------
// GET /api/clubs/attendance?date=&language=&stage=
//   admin / manager: any club (phone shown)
//   club trainer:   own club only (no phone numbers)
// ---------------------------------------------------------------------
const attendance = async (req, res) => {
  try {
    const date = normalizeDateKey(req.query.date) || dateKey();
    let language = normLanguage(req.query.language);
    let stage = normStage(req.query.stage);
    const admin = isAdmin(req.user);
    if (!admin) {
      const me = await User.findById(req.user._id).select("role language teacherStage teacherSection").lean();
      if (!club.isClubTrainer(me)) return res.status(403).json({ message: "Only the club trainer can see this." });
      language = normLanguage(me.language) || "English";
      stage = normStage(me.teacherStage) || "stage1";
    }
    const q = { date };
    if (language) q.language = language;
    if (stage) q.stage = stage;
    const rows = await ClubAttendance.find(q).sort({ firstJoinAt: 1 }).lean();
    const list = rows.map((r) => ({
      id: String(r._id),
      userId: String(r.userId),
      name: r.userName,
      ...(admin ? { phone: r.userPhone } : {}),
      mode: r.userMode,
      section: r.section,
      language: r.language,
      stage: r.stage,
      firstJoinAt: r.firstJoinAt,
      lastLeaveAt: r.leaveTime || null,
      inClubNow: !!r.joinTime,
      minutes: r.totalMinutesSpent || 0,
      joinCount: r.joinCount || 0,
      sessions: (r.sessions || []).map((s) => ({ in: s.in, out: s.out })),
    }));
    res.set("Cache-Control", "no-store");
    res.status(200).json({
      success: true,
      date,
      language: language || "all",
      stage: stage || "all",
      total: list.length,
      totalMinutes: list.reduce((a, r) => a + r.minutes, 0),
      rows: list,
    });
  } catch (e) {
    console.error("Club attendance error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// ---------------------------------------------------------------------
// 🔒 Outside trainer hours a club room is closed (checked every 5 min, leader only)
// ---------------------------------------------------------------------
let closer = null;
const startClubCloser = (io) => {
  if (closer) return;
  closer = setInterval(async () => {
    if (lk.provider() !== "livekit" || !lk.isConfigured()) return;
    const outside = !club.inClubHours(); // only when CLUB_HOURS is set
    const today = club.tag();
    try {
      const rooms = await lk.listLiveRooms();
      let closed = 0;
      for (const r of rooms) {
        if (!club.isClubRoom(r.name)) continue;
        const old = (club.parseClubRoom(r.name) || {}).day !== today; // yesterday's club still open
        if (!outside && !old) continue;
        await lk.closeRoom(r.name);
        closed++;
        console.log(`🗣 Club closed (${old ? "new day" : "outside club hours"}): ${r.name}`);
        if (io) io.to("admin_room").emit("live_rooms_changed", { room: r.name, live: false, at: Date.now() });
      }
      // students still marked "in the club" → close their open segment
      if (outside && closed) {
        await ClubAttendance.updateMany({ date: dateKey(), joinTime: { $ne: null } }, { $set: { joinTime: null, leaveTime: new Date() } });
      }
    } catch (e) {
      console.error("Club closer:", e.message);
    }
  }, 5 * 60 * 1000);
  closer.unref();
};

module.exports = {
  history,
  accessStage,
  mayJoinClub,
  grantAccess,
  removeAccess,
  listAccess,
  joinClub,
  syncClub,
  leaveClub,
  isClubAttendanceId,
  myClubs,
  trainerClub,
  overview,
  attendance,
  startClubCloser,
  _internal: { closeSegment, clubTrainers },
};