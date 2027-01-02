// =====================================================
// 🎧 /api/rtc — LiveKit audio classes (new app versions)
//
//   POST /api/rtc/prepare-call   same as before: server decides the class
//   POST /api/rtc/token          kept for old "prewarm" code (nothing to fetch now)
//   POST /api/rtc/room-token     { room } → { token, url } to join that class
//   POST /api/rtc/room/state     { room, custom }  trainer: mic lock + practice
//   POST /api/rtc/room/kick      { room, userId }  trainer: remove a student
//   POST /api/rtc/room/mute      { room, userIds } or { room, all: true }
//   POST /api/rtc/room/end       { room }          end the class for everyone
// =====================================================
const lk = require("../../utils/livekit");
const club = require("../../utils/club");
const { getModes, rainCovers } = require("../../utils/classMode");
const { dateKey } = require("../../utils/time");
const { STAFF_ROLES, normSection } = require("../../utils/normalize");
const { effectiveSection } = require("./sectionMergeController");
const { guestStagesOf } = require("./hindiStageMergeController");
const { englishGuestStagesOf } = require("./englishStageMergeController");

const isStaff = (u) => !!u && STAFF_ROLES.includes(u.role);
const isAdminRole = (u) => !!u && ["admin", "manager"].includes(u.role);
const isAssembly = (room) => String(room || "").startsWith("assembly_");
/** 🎙 special class: only Sir (admin / manager) runs it. Trainers there are listeners. */
const mayRun = (u, room) => (isAssembly(room) ? isAdminRole(u) : isStaff(u));
const { liveBlockReason } = require("../../utils/stageAccess");
const { normStage } = require("../../utils/normalize");
// english_stage2_secA_… / hindi_stage1_… / offline_english_stage3_… → language + stage of the room
const roomStage = (room) => {
  const m = room.match(/^(?:offline_)?(english|hindi)_(stage\d)_/);
  return m ? { language: m[1] === "hindi" ? "Hindi" : "English", stage: m[2] } : null;
};
const todayTag = () => dateKey().split("-").reverse().join(""); // YYYYMMDD (IST)
const ROOM_RE = /^[a-z0-9_]{5,120}$/;
const MAX_WATCHERS = Math.max(1, Number(process.env.MAX_WATCHERS) || 5); // admins listening to one class

/** May this student join this room today? (staff: any room) */
const mayJoin = async (user, room) => {
  if (isStaff(user)) return true;
  if (!ROOM_RE.test(room) || !room.includes(`_${todayTag()}_`)) return false;

  // 👤 1on1 room: only THAT student (and staff, above)
  const oneRoom = require("../../utils/oneToOne").parseRoom(room);
  if (oneRoom) return String(user._id).toLowerCase() === oneRoom.studentId;

  // 🗣 club: only students given access to THIS club
  if (club.isClubRoom(room)) {
    const c = club.parseClubRoom(room);
    const clubs = require("./clubController");
    if (await clubs.mayJoinClub(user, c.language, c.stage)) return true;
    // 🗣 club merge: members of a club merged into this one may join it
    const guests = await require("./clubMergeController").clubGuestStagesOf(c.language, c.stage);
    for (const g of guests) if (await clubs.mayJoinClub(user, c.language, g)) return true;
    return false;
  }
  if (room.startsWith("assembly_")) return !liveBlockReason(user, "English", "stage1", { assembly: true }) && !!(await getModes()).assembly;
  // 🎓 finished stage / dropout → no live class (study material only)
  const rs = roomStage(room);
  if (rs && liveBlockReason(user, rs.language, rs.stage)) {
    // 🔀 Hindi stage merge: a Stage 1 student may join Stage 3's class when
    // Stage 1 is merged into Stage 3 today (checked with their OWN stage)
    // 🔀 English stage merge (online, or offline rain-day room): same idea
    if (rs.language === "English") {
      const guests = await englishGuestStagesOf(rs.stage, room.startsWith("offline_") ? "offline" : "online");
      if (!guests.some((g) => !liveBlockReason(user, "English", g))) return false;
    } else {
      if (room.startsWith("offline_")) return false;
      const guests = await guestStagesOf(rs.stage);
      if (!guests.some((g) => !liveBlockReason(user, "Hindi", g))) return false;
    }
  }
  if (room.startsWith("offline_")) {
    // only the stages the admin moved online today
    if (user.mode !== "offline") return false;
    const st = (room.match(/^offline_[a-z]+_(stage\d)_/) || [])[1];
    const rain = (await getModes()).rain;
    return !rain || rainCovers(rain, st); // switched off meanwhile → let the running class finish
  }
  if (room.startsWith("hindi_")) return true;

  const m = room.match(/^english_(stage\d)_sec([a-z0-9]+)_/);
  if (!m) return false;
  const own = normSection(user.onlineSection);
  if (own === "None") return true; // no section set yet → old behaviour (any English class of the day)
  if (m[2] === own.toLowerCase()) return true;
  const eff = await effectiveSection(m[1], own); // Section B merged into A → may join A
  return m[2] === String(eff.section).toLowerCase();
};

const fail = (res, e, msg) => {
  console.error(`RTC ${msg}:`, e && e.message ? e.message : e);
  res.status(502).json({ error: msg });
};

// Old prewarm code asks for a "Stream token" — LiveKit needs none up front
const rtcToken = (req, res) =>
  res.status(200).json({ token: "livekit", apiKey: "livekit", userId: String(req.user._id), rtc: "livekit" });

const roomToken = async (req, res) => {
  try {
    if (lk.provider() !== "livekit" || !lk.isConfigured()) {
      return res.status(503).json({ error: "Audio classes are not set up yet" });
    }
    const room = String(req.body.room || "").trim().toLowerCase();
    if (!ROOM_RE.test(room)) return res.status(400).json({ error: "room is required" });
    if (!(await mayJoin(req.user, room))) return res.status(403).json({ error: "This is not your class" });
    // special class: trainers too may only join while Sir's class is LIVE
    // (before: a trainer's phone re-joining after "End" made a NEW empty room and
    //  stayed in it — the class never ended on the trainer side)
    if (!mayRun(req.user, room) && !(await lk.isRoomLive(room))) {
      return res.status(409).json({
        error: isAssembly(room)
          ? "Sir's special class is not live right now. If it has not started yet, tap Join again when it starts."
          : "The class has not started yet",
        started: false,
        ended: isAssembly(room),
      });
    }
    // 🎙 in Sir's class only Sir (admin / manager) has host powers — trainers are listeners
    const staff = isStaff(req.user) && (!isAssembly(room) || isAdminRole(req.user));
    // 🎧 Sir's class: everyone except Sir / managers joins as a LISTENER (no mic track)
    //    → a student can talk only when Sir allows them (or opens all mics)
    //    👨‍🏫 trainers are NOT listeners: they may talk any time (Sir's "Mute everyone"
    //    only mutes students) — they help Sir run the class
    const trainerInSirClass = isAssembly(room) && req.user.role === "teacher";
    const listener = isAssembly(room) && !isAdminRole(req.user) && !trainerInSirClass;
    const token = await lk.joinToken({
      userId: req.user._id,
      name: req.user.name,
      room,
      staff,
      listener,
      speak: listener && lk.mayTalk(room, req.user._id),
      role: trainerInSirClass ? "trainer" : "",
    });
    res.status(200).json({ token, url: process.env.LIVEKIT_URL, room });
  } catch (e) {
    fail(res, e, "Could not join the class");
  }
};

const roomArg = (req, res) => {
  const room = String(req.body.room || "").trim().toLowerCase();
  if (!ROOM_RE.test(room)) {
    res.status(400).json({ error: "room is required" });
    return null;
  }
  // 🎙 special class controls (end / mute / kick / mic rules) = Sir only, not trainers
  if (!mayRun(req.user, room)) {
    res.status(403).json({ error: "Only the admin can control the special class" });
    return null;
  }
  return room;
};

const setState = async (req, res) => {
  const room = roomArg(req, res);
  if (!room) return;
  try {
    const custom = req.body.custom && typeof req.body.custom === "object" ? req.body.custom : {};
    const text = JSON.stringify(custom);
    if (text.length > 60000) return res.status(400).json({ error: "State too large" });
    await lk.setRoomState(room, custom);
    // 🎙 Sir's class: mic rules changed → give / take mic permission right away
    if (isAssembly(room)) {
      try {
        await lk.applyAssemblyMics(room, custom);
      } catch (e) {
        console.error("Assembly mic rules error:", e.message);
      }
    }
    res.status(200).json({ success: true });
  } catch (e) {
    fail(res, e, "Could not update the class");
  }
};

const kick = async (req, res) => {
  const room = roomArg(req, res);
  if (!room) return;
  try {
    await lk.removeUser(room, String(req.body.userId || ""));
    res.status(200).json({ success: true });
  } catch (e) {
    fail(res, e, "Could not remove the student");
  }
};

const mute = async (req, res) => {
  const room = roomArg(req, res);
  if (!room) return;
  try {
    if (req.body.all === true) {
      const n = await lk.muteAllExcept(room, req.user._id);
      return res.status(200).json({ success: true, muted: n });
    }
    const ids = (Array.isArray(req.body.userIds) ? req.body.userIds : []).map(String).slice(0, 500);
    await lk.muteUsers(room, ids);
    res.status(200).json({ success: true, muted: ids.length });
  } catch (e) {
    fail(res, e, "Could not mute");
  }
};

/**
 * 👥 Is this the trainer's OWN class? A trainer who joined a merged class (or a manager
 * who joined Sir's class as co-host is fine) must not close it for everyone —
 * their "End class" just leaves.
 */
const ownsRoom = (u, room) => {
  if (!u || u.role !== "teacher") return true; // admin / manager: always
  const rs = roomStage(room);
  if (!rs) return true; // club rooms etc.: as before
  if (normStage(u.teacherStage) !== rs.stage) return false;
  const m = room.match(/^(?:offline_)?english_stage\d_sec([a-e])_/);
  if (!m) return true; // Hindi / offline: stage is enough
  return String(u.teacherSection || "").toLowerCase() === m[1];
};

const end = async (req, res) => {
  const room = roomArg(req, res);
  if (!room) return;
  if (!ownsRoom(req.user, room)) {
    // the host trainer's class keeps running — this trainer just left
    return res.status(200).json({ success: true, left: true, message: "You left. The class continues with its own trainer." });
  }
  try {
    await lk.closeRoom(room); // everyone is disconnected → apps show "The trainer ended the class"
    if (req.io) req.io.to("admin_room").emit("live_rooms_changed", { room, live: false, at: Date.now() });
    if (String(room).startsWith("assembly_")) {
      // special class: tell every phone (also the minimized ones) to close it now
      if (req.io) req.io.emit("assembly_ended", { callId: room });
      require("./streamController").forgetAssembly();
    }
    res.status(200).json({ success: true });
  } catch (e) {
    fail(res, e, "Could not end the class");
  }
};

// =====================================================
// 👀 ADMIN / PRINCIPAL WATCHES ANY CLASS (no extra account)
//   GET  /api/rtc/live-rooms      → every class running now (today), with student count
//   POST /api/rtc/observe-token   { room } → join hidden + listen only
// =====================================================
const describeRoom = (name) => {
  let m = name.match(/^english_(stage\d)_sec([a-z0-9]+)_/);
  if (m) {
    return { language: "English", stage: m[1], section: m[2].toUpperCase(), mode: "online", kind: "class" };
  }
  m = name.match(/^hindi_(stage\d)_/);
  if (m) return { language: "Hindi", stage: m[1], section: "", mode: "online", kind: "class" };
  m = name.match(/^offline_(english|hindi)_(stage\d)_/);
  if (m) {
    return { language: m[1] === "hindi" ? "Hindi" : "English", stage: m[2], section: "", mode: "offline", kind: "class" };
  }
  if (name.startsWith("assembly_")) return { language: "", stage: "", section: "", mode: "online", kind: "special" };
  const o = require("../../utils/oneToOne").parseRoom(name);
  if (o) return { language: o.language, stage: "", section: "1on1", mode: "online", kind: "one", studentId: o.studentId };
  const c = club.parseClubRoom(name);
  if (c) return { language: c.language, stage: c.stage, section: "Club", mode: "online", kind: "club" };
  return { language: "", stage: "", section: "", mode: "", kind: "other" };
};

const liveRooms = async (req, res) => {
  try {
    if (lk.provider() !== "livekit" || !lk.isConfigured()) {
      return res.status(503).json({ error: "Audio classes are not set up yet" });
    }
    const tag = `_${todayTag()}_`;
    const list = (await lk.listLiveRooms())
      .filter((r) => r.name.includes(tag) || r.name.startsWith("assembly_"))
      .map((r) => ({ ...r, ...describeRoom(r.name) }))
      .filter((r) => r.kind !== "other")
      .sort((a, b) => (a.language + a.stage + a.section).localeCompare(b.language + b.stage + b.section));
    // 👤 1on1 rooms: show "Ramesh with Raju • Stage 2"
    const ones = list.filter((r) => r.kind === "one");
    if (ones.length) {
      const one = require("../../utils/oneToOne");
      const people = await require("../../Models/users")
        .find({ _id: { $in: ones.map((r) => r.studentId) } })
        .select("name oneToOne englishAccess hindiAccess")
        .lean();
      for (const r of ones) {
        const p = people.find((x) => String(x._id) === r.studentId);
        if (!p) continue;
        r.studentName = p.name;
        r.trainerName = (p.oneToOne && p.oneToOne.trainerName) || "";
        r.stage = one.studentStage(p, r.language);
        r.slot = one.slotLabel(p.oneToOne);
        // studentId stays: the admin "Start a class → 1on1" list marks the ones already LIVE
      }
    }
    res.status(200).json({ rooms: list });
  } catch (e) {
    fail(res, e, "Could not load live classes");
  }
};

const observeToken = async (req, res) => {
  try {
    if (lk.provider() !== "livekit" || !lk.isConfigured()) {
      return res.status(503).json({ error: "Audio classes are not set up yet" });
    }
    const room = String(req.body.room || "").trim().toLowerCase();
    if (!ROOM_RE.test(room)) return res.status(400).json({ error: "room is required" });
    if (!(await lk.isRoomLive(room))) return res.status(409).json({ error: "This class has ended" });
    const speak = req.body.speak === true || req.body.speak === "true"; // 🎙 admin wants to talk
    if (speak) console.log(`🎙 Admin ${req.user.name} speaking in ${room}`);

    // 👀 up to MAX_WATCHERS admins / managers in one class at the same time (default 5)
    // (re-joining for Speak / mic-off sends the old identity → not counted twice)
    const mine = `observer_${String(req.user._id)}_`;
    const again = String(req.body.identity || "");
    const identity = again.startsWith(mine) && /^[a-z0-9_]{10,80}$/i.test(again) ? again : "";
    if (!identity) {
      let watching = 0;
      try {
        watching = await lk.countObservers(room);
      } catch (_) {}
      if (watching >= MAX_WATCHERS) {
        return res.status(409).json({
          error: `${MAX_WATCHERS} admins are already listening to this class. Try again when one of them leaves.`,
          full: true,
        });
      }
    }
    const token = await lk.joinToken({ userId: req.user._id, name: req.user.name, room, staff: true, observer: true, speak, identity });
    res.status(200).json({ token, url: process.env.LIVEKIT_URL, room });
  } catch (e) {
    fail(res, e, "Could not open the class");
  }
};

// POST /api/rtc/observe-speak  { room, speak: true|false }
// The admin listening quietly presses "Speak" → visible as "Name (Admin)" + mic allowed.
const observeSpeak = async (req, res) => {
  try {
    if (lk.provider() !== "livekit" || !lk.isConfigured()) {
      return res.status(503).json({ error: "Audio classes are not set up yet" });
    }
    const room = String(req.body.room || "").trim().toLowerCase();
    if (!ROOM_RE.test(room)) return res.status(400).json({ error: "room is required" });
    const speak = req.body.speak === true || req.body.speak === "true";
    await lk.setObserverSpeaking(room, req.user._id, req.user.name, speak, req.body.identity);
    res.status(200).json({ ok: true, speak });
  } catch (e) {
    if (/not.?found/i.test(String(e && e.message))) {
      return res.status(404).json({ error: "Join the class first" });
    }
    fail(res, e, "Could not change the mic");
  }
};

// GET /api/rtc/room-check?room=…  → everyone in the class + who is sending sound
const roomCheck = async (req, res) => {
  try {
    const room = String(req.query.room || "").trim().toLowerCase();
    if (!ROOM_RE.test(room)) return res.status(400).json({ error: "room is required" });
    const people = await lk.roomCheck(room);
    console.log(`🔍 Room check ${room}:`, JSON.stringify(people));
    res.status(200).json({ room, people });
  } catch (e) {
    fail(res, e, "Could not check the class");
  }
};

module.exports = {
  roomCheck,
  observeSpeak,
  rtcToken,
  roomToken,
  setState,
  kick,
  mute,
  end,
  liveRooms,
  observeToken,
  _internal: { mayJoin, describeRoom },
};