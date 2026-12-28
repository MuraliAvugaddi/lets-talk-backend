// =====================================================
// 🏠 ADMIN HOME DASHBOARD — everything an owner / manager checks first, in ONE call
//   GET /api/admin/home
//   → { date, students, attendance, trainers, me, team, live, chats, clubs, tests, todo }
//
//   students    total • online / offline • English / Hindi • new today • waiting for access
//   attendance  students who came to class today (present / late) + in class right now
//   trainers    trainer check-in today (present / late / absent) — same numbers as Trainer Attendance
//   me / team   my own office attendance today + the office team
//   live        classes live right now + people inside (LiveKit)
//   chats       student chats waiting for the manager / active today
//   clubs       speaking club: joined today / in a club right now
//   tests       tests submitted today + average • trainer tests waiting for approval
//   todo        "needs you" counts (fee screenshots, access, trainer tests, promotions, merges)
//
// The shared part is cached 20 s (many admins / tabs = a few counts, not a load);
// "me" is read fresh for every person.
// =====================================================
const User = require("../../Models/users");
const Attendance = require("../../Models/attendance");
const ChatThread = require("../../Models/chatThread");
const ClubAttendance = require("../../Models/clubAttendance");
const Result = require("../../Models/result");
const TestDraft = require("../../Models/testDraft");
const SectionMerge = require("../../Models/sectionMerge");
const StageMerge = require("../../Models/stageMerge");
const StaffAttendance = require("../../Models/staffAttendance");
const { PANEL_ROLES } = require("../../utils/normalize");
const { dateKey } = require("../../utils/time");

const CACHE_MS = 20 * 1000;
let cache = null; // { at, date, data }

/** IST midnight of today as a Date */
const istMidnight = () => {
  const [d, m, y] = dateKey().split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) - 330 * 60 * 1000);
};

/** run an Express handler and catch what it would send (re-use Trainer Attendance's own numbers) */
const callHandler = (fn, query) =>
  new Promise((resolve) => {
    const res = {
      set() {
        return this;
      },
      status(c) {
        this.code = c;
        return this;
      },
      json(b) {
        resolve(this.code && this.code !== 200 ? null : b);
      },
    };
    Promise.resolve(fn({ query, user: { role: "admin" } }, res)).catch(() => resolve(null));
  });

const liveNow = async () => {
  try {
    const lk = require("../../utils/livekit");
    if (lk.provider() !== "livekit" || !lk.isConfigured()) return { available: false, classes: 0, people: 0 };
    const tag = `_${dateKey().split("-").reverse().join("")}_`;
    const rooms = (await lk.listLiveRooms()).filter((r) => r.name.includes(tag) || r.name.startsWith("assembly_"));
    return {
      available: true,
      classes: rooms.length,
      people: rooms.reduce((n, r) => n + (r.participants || 0), 0),
      special: rooms.some((r) => r.name.startsWith("assembly_")),
    };
  } catch (_) {
    return { available: false, classes: 0, people: 0 };
  }
};

const shared = async () => {
  const date = dateKey();
  if (cache && cache.date === date && Date.now() - cache.at < CACHE_MS) return cache.data;
  const since = istMidnight();
  const student = { role: "student", isDropout: { $ne: true } };
  const { getTrainerAttendance } = require("./attendanceController");
  const { _internal: badges } = require("./adminBadgeController");

  const [
    total,
    online,
    offline,
    hindi,
    newToday,
    needsAccess,
    feeVerification,
    attRows,
    trainerAtt,
    teamRows,
    teamTotal,
    live,
    chatsWaiting,
    chatsToday,
    clubRows,
    resultsToday,
    trainerTests,
    promotions,
    merges1,
    merges2,
  ] = await Promise.all([
    User.countDocuments(student),
    User.countDocuments({ ...student, mode: "online" }),
    User.countDocuments({ ...student, mode: "offline" }),
    User.countDocuments({ ...student, language: "Hindi" }),
    User.countDocuments({ role: "student", createdAt: { $gte: since } }),
    User.countDocuments(badges.needsAccessFilter()),
    User.countDocuments({ role: "student", feePaymentStatus: "pending_verification" }),
    Attendance.find({ date }).select("userId userMode language arrivalStatus status joinTime").lean(),
    callHandler(getTrainerAttendance, { date }),
    StaffAttendance.find({ date }).select("status").lean(),
    User.countDocuments({ role: { $in: PANEL_ROLES } }),
    liveNow(),
    ChatThread.countDocuments({ status: "with_manager", lastMessageAt: { $ne: null } }),
    ChatThread.countDocuments({ lastMessageAt: { $gte: since } }),
    ClubAttendance.find({ date }).select("userId joinTime").lean(),
    Result.find({ completedAt: { $gte: since } }).select("score totalQuestions").lean(),
    TestDraft.countDocuments({ status: "pending" }),
    require("../../Models/promotionRequest").countDocuments({ status: "pending" }),
    SectionMerge.countDocuments({ isActive: true }),
    StageMerge.countDocuments({ isActive: true }),
  ]);

  // 🎧 students in class today (one row per student per language/stage → count people once)
  const came = new Set();
  const late = new Set();
  const inClass = new Set();
  let cameOnline = 0;
  let cameOffline = 0;
  for (const r of attRows) {
    const id = String(r.userId);
    const st = r.arrivalStatus && r.arrivalStatus !== "Absent" ? r.arrivalStatus : r.status;
    if (st === "Present" || st === "Late" || st === "Partial") {
      if (!came.has(id)) {
        if (r.userMode === "offline") cameOffline++;
        else cameOnline++;
      }
      came.add(id);
      if (st === "Late") late.add(id);
    }
    if (r.joinTime) inClass.add(id);
  }

  const clubPeople = new Set(clubRows.map((r) => String(r.userId)));
  const clubNow = new Set(clubRows.filter((r) => r.joinTime).map((r) => String(r.userId)));

  const pctSum = resultsToday.reduce((n, r) => n + (r.totalQuestions > 0 ? (r.score * 100) / r.totalQuestions : 0), 0);
  const passed = resultsToday.filter((r) => r.totalQuestions > 0 && r.score * 2 >= r.totalQuestions).length;
  const tt = (trainerAtt && trainerAtt.totals) || {};

  const data = {
    date,
    students: { total, online, offline, english: total - hindi, hindi, newToday },
    attendance: {
      came: came.size,
      late: late.size,
      online: cameOnline,
      offline: cameOffline,
      inClassNow: inClass.size,
      percent: total ? Math.round((came.size / total) * 100) : null,
    },
    trainers: {
      total: tt.total || 0,
      present: tt.present || 0,
      late: tt.late || 0,
      absent: tt.absent || 0,
      holiday: !!(trainerAtt && trainerAtt.holiday),
    },
    team: {
      total: teamTotal,
      present: teamRows.filter((r) => r.status === "Present").length,
      late: teamRows.filter((r) => r.status === "Late").length,
    },
    live,
    chats: { waiting: chatsWaiting, today: chatsToday },
    clubs: { today: clubPeople.size, now: clubNow.size },
    tests: {
      today: resultsToday.length,
      passed,
      average: resultsToday.length ? Math.round(pctSum / resultsToday.length) : null,
      trainerTestsWaiting: trainerTests,
    },
    todo: {
      feeVerification,
      needsAccess,
      trainerTests,
      promotions,
      chats: chatsWaiting,
      merges: merges1 + merges2,
    },
  };
  cache = { at: Date.now(), date, data };
  return data;
};

// GET /api/admin/home
const getHome = async (req, res) => {
  try {
    const [data, mine] = await Promise.all([
      shared(),
      req.user && req.user._id ? StaffAttendance.findOne({ userId: req.user._id, date: dateKey() }).lean() : null,
    ]);
    res.set("Cache-Control", "no-store");
    res.status(200).json({
      success: true,
      ...data,
      me: mine ? { status: mine.status, markedAt: mine.markedAt, lateByMinutes: mine.lateByMinutes || 0 } : null,
    });
  } catch (e) {
    console.error("Admin home error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

module.exports = { getHome, _internal: { clear: () => (cache = null), istMidnight } };