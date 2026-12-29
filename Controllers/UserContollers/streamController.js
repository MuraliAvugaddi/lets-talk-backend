const { StreamClient } = require("@stream-io/node-sdk");
const { streamName } = require("../../utils/streamName"); // 🧩 A → "Stream E1"
const User = require("../../Models/users");
const { isValidId, STAFF_ROLES, ADMIN_ROLES, normStage, normLanguage } = require("../../utils/normalize");
const { getModes, rainCovers } = require("../../utils/classMode");
const { ensureUser, addMember } = require("../../utils/streamBatch");
const { dateKey } = require("../../utils/time");
const { effectiveSection } = require("./sectionMergeController");
const { effectiveHindiStage, stageName } = require("./hindiStageMergeController");
const { effectiveEnglishStage } = require("./englishStageMergeController"); // 🔀 English stage merge
const lk = require("../../utils/livekit");
const club = require("../../utils/club");

// Keys come ONLY from environment variables. The old secret was public on
// GitHub — rotate it in the Stream dashboard and put the new one on Render.
let cachedClient = null;

// 🎙 Special class: is the admin's call live? (so 2,500 waiting students don't each ask Stream)
const assemblyLive = new Map(); // callId → { live, at }
const assemblyPushed = new Set(); // special classes that already sent "Sir is LIVE now"
// 🧩 4 backend workers: tell every worker "push already sent" (else Sir re-joining or the
//    manager joining on another worker sent the same "LIVE now" push again)
const pushBus = require("../../utils/clusterBus");
pushBus.on("stream.assemblyPushed", (id) => assemblyPushed.add(String(id)));
const ASSEMBLY_CACHE_MS = 30000;

// ⚡ NORMAL CLASSES: is this call live? — remembered for a few seconds.
// Stream allows only ~1,000 "get call" requests per minute for the WHOLE app.
// Without this, 2,000 students joining at 5:30 (and the 30-second section check
// every phone makes in class) would ask Stream thousands of times a minute →
// "Could not prepare the class" errors. With it: ~1 request per class per 10 s.
const callState = new Map(); // callId → { started, ended, custom, at }
const callInflight = new Map(); // callId → Promise (many students at once → ONE Stream request)
const LIVE_TTL_MS = 10000; // class is live → re-check after 10 s
const WAIT_TTL_MS = 4000; // not started yet → re-check after 4 s (trainer start clears it at once)

const readCallState = async (call, callId) => {
  const c = callState.get(callId);
  if (c && Date.now() - c.at < (c.started ? LIVE_TTL_MS : WAIT_TTL_MS)) return c;
  if (callInflight.has(callId)) return callInflight.get(callId);
  const p = (async () => {
    try {
      const r = await call.get();
      const ended = !!(r.call && r.call.ended_at);
      const state = { started: !ended, ended, custom: (r.call && r.call.custom) || {}, at: Date.now() };
      callState.set(callId, state);
      return state;
    } catch (e) {
      const status = e && e.metadata ? e.metadata.responseCode : null;
      if (status === 404 || (e && e.code === 16)) {
        const state = { started: false, ended: false, custom: {}, at: Date.now() };
        callState.set(callId, state);
        return state;
      }
      throw e;
    } finally {
      callInflight.delete(callId);
    }
  })();
  callInflight.set(callId, p);
  return p;
};

// keep memory small (call ids contain the date, old ones are never asked again)
setInterval(() => {
  const old = Date.now() - 10 * 60 * 1000;
  for (const [k, v] of callState) if (v.at < old) callState.delete(k);
}, 5 * 60 * 1000).unref();
const getStreamClient = () => {
  if (!cachedClient) {
    const { STREAM_API_KEY, STREAM_API_SECRET } = process.env;
    if (!STREAM_API_KEY || !STREAM_API_SECRET) {
      throw new Error("STREAM_API_KEY / STREAM_API_SECRET are not set");
    }
    cachedClient = new StreamClient(STREAM_API_KEY, STREAM_API_SECRET);
  }
  return cachedClient;
};

// POST /api/stream/token
// The Stream role is decided by the DATABASE role, never by the request body.
const getStreamToken = async (req, res) => {
  try {
    let user = req.user;
    if (!user) {
      const { userId } = req.body; // transition mode (no token yet)
      if (!isValidId(userId)) return res.status(400).json({ error: "userId is required" });
      user = await User.findById(userId).select("name role").lean();
      if (!user) return res.status(404).json({ error: "User not found" });
    }

    const id = String(user._id);
    const streamRole = STAFF_ROLES.includes(user.role) ? "admin" : "user";
    const client = getStreamClient();

    // iat 5 min in the past: if this computer's clock is a little ahead of
    // Stream's servers, the token is still accepted ("token used before iat").
    const iat = Math.floor(Date.now() / 1000) - 5 * 60;
    const token = client.generateUserToken({
      user_id: id,
      iat,
      exp: iat + 6 * 60 * 60 + 5 * 60, // one class day, not 24h
    });

    // Must finish before the client joins, otherwise a trainer could join with the wrong role.
    // Cached per server process so 300 students joining at 5:30 AM don't make 300 Stream API calls.
    // Batched: 2,500 students opening the class at once = ~25 Stream calls, not 2,500
    await ensureUser(client, { id, name: user.name || "User", role: streamRole });

    res.status(200).json({ token, userId: id, role: streamRole, apiKey: process.env.STREAM_API_KEY });
  } catch (error) {
    console.error("Error generating Stream token:", error);
    res.status(500).json({ error: "Could not create class token" });
  }
};

// =====================================================
// POST /api/stream/prepare-call  { language, stage, section, type }
// The SERVER decides the call id and creates the call, so:
//   • a new, clean call every day (yesterday's ended/locked state never sticks)
//   • trainers never need "create call" permission on the phone
//   • students learn "class not started yet" instead of a cryptic error
//   • any Stream problem comes back as a readable message
// =====================================================
// CALL_VERSION: bump it (v3, v4 …) to give every class a brand-new, clean call
// if a call's data ever gets broken. "v3" leaves the calls broken by the old video setting behind.
const CALL_VERSION = process.env.STREAM_CALL_VERSION || "v3";
const today = () => dateKey().split("-").reverse().join(""); // YYYYMMDD (IST)

// 🌧 Rain day: an offline trainer's class held online (no sections offline)
const buildOfflineCallId = ({ language, stage }) =>
  `offline_${String(language).toLowerCase()}_${stage}_class_${today()}_${CALL_VERSION}`;

// 🎙 Principal class: ONE call for everyone (new id every time the admin starts it)
const buildAssemblyCallId = (assembly) =>
  `assembly_${(assembly && assembly.sessionKey) || "all"}_${today()}_${CALL_VERSION}`;

const buildCallId = ({ language, stage, section, type }) => {
  const day = today();
  if (language === "Hindi") return `hindi_${stage}_${type}_${day}_${CALL_VERSION}`;
  const sec = String(section || "a").toLowerCase().replace(/[^a-z0-9]/g, "") || "a";
  return `english_${stage}_sec${sec}_${type}_${day}_${CALL_VERSION}`;
};

// The apps (Stream Flutter 1.5) CRASH while joining if the call's custom data
// holds a null value ("type 'Null' is not a subtype of type 'Object'"), and
// show only "connect cancelled". Remove null values before anyone joins.
const hasNull = (obj) => !!obj && Object.values(obj).some((v) => v === null || v === undefined);
const withoutNulls = (obj) =>
  Object.fromEntries(Object.entries(obj || {}).filter(([, v]) => v !== null && v !== undefined));

const prepareCall = async (req, res) => {
  // 🎧 New apps call /api/rtc/prepare-call (LiveKit). Once the institute has moved
  // to LiveKit, old app versions (Stream) must update — otherwise the trainer and
  // the students would sit in two different systems.
  const rtc = req.rtc === "livekit" ? "livekit" : "stream";
  if (rtc === "stream" && lk.provider() === "livekit") {
    return res.status(426).json({ error: "Please update the Let's Speak app to join classes.", update: true });
  }
  if (rtc === "livekit" && lk.provider() !== "livekit") {
    return res.status(503).json({ error: "Classes are not available in this app version yet. Please try again later." });
  }
  try {
    let user = req.user;
    if (!user) {
      const { userId } = req.body; // transition mode (no token yet)
      if (!isValidId(userId)) return res.status(400).json({ error: "userId is required" });
      user = await User.findById(userId).select("name role mode onlineSection teacherSection").lean();
      if (!user) return res.status(404).json({ error: "User not found" });
    }
    if (user.mode === undefined || user.onlineSection === undefined) {
      try {
        const u = await User.findById(user._id).select("mode onlineSection teacherSection").lean();
        user = { ...user, mode: u ? u.mode : user.mode || "online", onlineSection: u ? u.onlineSection : "", teacherSection: u ? u.teacherSection : "" };
      } catch (_) {
        user = { ...user, mode: user.mode || "online", onlineSection: user.onlineSection || "" };
      }
    }

    const language = normLanguage(req.body.language) || "English";
    const stage = normStage(req.body.stage) || "stage1";
    const rawType = String(req.body.type || "class").toLowerCase();
    const type = rawType === "club" ? "club" : "class";
    const modes = await getModes();
    const isAdmin = ADMIN_ROLES.includes(user.role);

    // 🎙 PRINCIPAL CLASS — admin hosts, everyone else listens
    if (rawType === "assembly") {
      if (!modes.assembly) {
        return res.status(200).json({ callId: "", started: false, assembly: false, message: "No principal class right now" });
      }
      const extra = { assembly: true, title: modes.assembly.title, startTime: modes.assembly.startTime };
      const assemblyId = buildAssemblyCallId(modes.assembly);
      if (isAdmin) {
        const ok = await hostCall(res, user, assemblyId, { ...extra, host: true }, rtc);
        if (ok) {
          assemblyLive.set(assemblyId, { live: true, at: Date.now() });
          // everyone waiting on the "not started yet" screen joins right away
          if (req.io) req.io.emit("assembly_live", { callId: assemblyId, title: modes.assembly.title });
          // 🔴 phones with the app CLOSED get a push "Sir is LIVE now" (once per special class,
          //    not again when the manager joins as co-host or Sir re-joins after a drop)
          if (!assemblyPushed.has(assemblyId)) {
            pushBus.publish("stream.assemblyPushed", assemblyId);
            try {
              require("../../utils/notify").specialClassLive(modes.assembly.title);
            } catch (_) {}
          }
        }
        return;
      }
      return joinAsMember(res, user, assemblyId, extra, rtc);
    }

    // 🗣 CLUB: one room per language + stage for every section / timing
    if (type === "club") return prepareClub(req, res, user, { language, stage, modes, isAdmin, rtc });

    // 🎙 SPECIAL CLASS ON → every student's normal "Join" (any language, stage, stream)
    //    and every trainer's "Start class" goes to Sir's class. Trainers join as listeners.
    //    One join = attendance for every stage the student has (join-online-class).
    if (modes.assembly && type === "class" && !isAdmin) {
      const extra = {
        assembly: true,
        title: modes.assembly.title,
        startTime: modes.assembly.startTime,
        message: `Today everyone is in ${modes.assembly.title || "the special class"}.`,
      };
      return joinAsMember(res, user, buildAssemblyCallId(modes.assembly), extra, rtc);
    }

    // 🌧 RAIN DAY — offline trainer + offline students meet online (one class per stage)
    //    admin may pick some stages only → other stages stay offline
    const rain = !!(modes.rain && type === "class" && user.mode === "offline" && rainCovers(modes.rain, stage));
    if (modes.rain && type === "class" && user.mode === "offline" && !rain && !STAFF_ROLES.includes(user.role)) {
      return res.status(409).json({
        error: `Today only ${(modes.rain.stages || []).map((s) => s.replace("stage", "Stage ")).join(", ")} is online. Your ${stage.replace("stage", "Stage ")} class is at the institute as usual.`,
        offlineToday: true,
      });
    }

    // 🔀 ENGLISH STAGE MERGE: Stage 2 merged into Stage 1 (online / offline) →
    // Stage 2 students join Stage 1's class (online: their own stream; offline: rain-day room).
    // Decided HERE, so the app already on phones goes to the right class.
    let englishStage = stage;
    let englishStageMerge = null;
    // 👥 a trainer whose class is merged may JOIN the host class and teach together
    //    (new trainer app sends joinMerged: true from the "merged" card)
    const joinMerged = user.role === "teacher" && (req.body.joinMerged === true || req.body.joinMerged === "true");
    let coTrainer = ""; // "Stage 1" / "Stream E2" = the class this trainer joins
    let onlineHostSection = ""; // offline stage → online stream (A … E)
    if (language === "English" && type === "class") {
      const staff = STAFF_ROLES.includes(user.role);
      const eff = await effectiveEnglishStage(stage, rain || user.mode === "offline" ? "offline" : "online");
      if (staff && eff.mergedInto && user.role === "teacher") {
        if (joinMerged) {
          englishStage = eff.stage;
          coTrainer = eff.label || stageName(eff.mergedInto);
          if (eff.hostSection) onlineHostSection = eff.hostSection;
        } else {
          const into = eff.label || stageName(eff.mergedInto);
          return res.status(409).json({
            error: `English ${stageName(stage)} is merged into ${into} right now — your students are in ${into}'s class. Join that class to teach together, or tap "I'm back — unmerge" to teach your own class.`,
            merged: true,
            canJoinMerged: true,
            mergedInto: into,
            mergeId: eff.mergeId,
          });
        }
      }
      if (!staff && eff.mergedInto) {
        englishStage = eff.stage;
        englishStageMerge = eff.mergedInto;
        // 🌐 offline stage merged into an ONLINE stream → that stream's online room
        if (eff.hostSection) onlineHostSection = eff.hostSection;
      }
    }

    // 🔀 SECTION MERGE (English online classes): Section B merged into A →
    // B students join A's call. Decided HERE from the database, so a student
    // can never land in the wrong class (old app, cached section …).
    // (after a stage merge the stream merge of the HOST stage counts)
    let section = req.body.section;
    let merge = {};
    if (!rain && language === "English" && type === "class") {
      const staff = STAFF_ROLES.includes(user.role);
      const own = staff ? section : (["A", "B", "C", "D", "E"].includes(String(user.onlineSection || "").toUpperCase()) ? user.onlineSection : section);
      const eff = await effectiveSection(englishStage, own);
      if (staff && eff.mergedInto && user.role === "teacher") {
        // Section B's trainer while B is merged into A
        if (joinMerged) {
          section = eff.section;
          coTrainer = coTrainer ? `${coTrainer} • ${streamName(eff.mergedInto)}` : streamName(eff.mergedInto);
        } else {
          return res.status(409).json({
            error: `${streamName(own)} is merged into ${streamName(eff.mergedInto)} right now — your students are in ${streamName(eff.mergedInto)}'s class. Join that class to teach together, or tap "I'm back — unmerge" to teach your own class.`,
            merged: true,
            canJoinMerged: true,
            mergedInto: eff.mergedInto,
            mergeId: eff.mergeId,
          });
        }
      }
      if (!staff) {
        section = eff.section;
        merge = { ownSection: String(own || "").toUpperCase(), section: eff.section, mergedInto: eff.mergedInto };
      }
    }
    if (englishStageMerge) {
      // the app shows "Stage 1" (it reads mergedInto) — attendance stays in the student's own stage
      merge = {
        ...merge,
        ownStage: stage,
        stage: englishStage,
        mergedInto: stageName(englishStageMerge),
        ...(onlineHostSection ? { ownSection: "", section: onlineHostSection } : {}),
      };
    }

    // 🔀 HINDI STAGE MERGE (Hindi has no sections): Stage 2 merged into Stage 1 →
    // Stage 2 students join Stage 1's call. Decided HERE, like the section merge.
    let callStage = englishStage; // English: host stage when merged (else own stage)
    if (!rain && language === "Hindi" && type === "class") {
      const staff = STAFF_ROLES.includes(user.role);
      const eff = await effectiveHindiStage(stage);
      if (staff && eff.mergedInto && user.role === "teacher") {
        // Stage 2's Hindi trainer while Stage 2 is merged into Stage 1
        // 🪜 Hindi LEVEL (Stage 2 is part of Level 1): she simply teaches the level class
        if (joinMerged || eff.level) {
          callStage = eff.stage;
          coTrainer = stageName(eff.mergedInto);
        } else {
          return res.status(409).json({
            error: `Hindi ${stageName(stage)} is merged into ${stageName(eff.mergedInto)} right now — your students are in ${stageName(eff.mergedInto)}'s class. Join that class to teach together, or tap "I'm back — unmerge" to teach your own class.`,
            merged: true,
            canJoinMerged: true,
            mergedInto: stageName(eff.mergedInto),
            mergeId: eff.mergeId,
          });
        }
      }
      if (!staff && eff.mergedInto) {
        callStage = eff.stage;
        merge = { ownStage: stage, stage: eff.stage, mergedInto: eff.mergedInto }; // app shows "Stage 1"
      }
    }

    // 🌐 offline stage merged into an online stream: that stream's room (+ its own stream merge)
    if (onlineHostSection) {
      const eff = await effectiveSection(callStage, onlineHostSection);
      section = eff.section;
    }
    const callId = onlineHostSection
      ? buildCallId({ language, stage: callStage, section, type })
      : rain
        ? buildOfflineCallId({ language, stage: callStage })
        : buildCallId({ language, stage: callStage, section, type });

    // 🔎 which class each person goes to (trainer and students must show the SAME id)
    console.log(
      `🎧 ${STAFF_ROLES.includes(user.role) ? "TRAINER" : "student"} ${user.name || user._id} • ${language} ${stage}` +
        `${callStage !== stage ? ` (merged → ${callStage})` : ""} → ${callId}`
    );

    // 👥 merged trainer → the SHARED class (speaks + helps).
    //    • the other trainer already started → join it as it is (nothing is reset)
    //    • nobody started yet → THIS trainer opens it now (no waiting for the other
    //      trainer); when the other trainer comes, they join the same live class and
    //      both teach together.
    if (coTrainer) {
      if (rtc !== "livekit") {
        // old apps (Stream): keep the old rule — the host trainer opens it
        return res.status(200).json({ callId, started: true, rtc, coTrainer: true, mergedInto: coTrainer });
      }
      const ok = await hostCall(res, user, callId, { coTrainer: true, mergedInto: coTrainer }, rtc);
      if (ok && req.io) {
        req.io.to("admin_room").emit("live_rooms_changed", { room: callId, live: true, at: Date.now() });
        if (type === "class") {
          // students of BOTH stages / streams waiting on "class not started" join now
          const sec = String(section || "").toUpperCase();
          req.io.emit("class_started", { language, stage: callStage, section: sec, callId, at: Date.now() });
          if (callStage !== stage) req.io.emit("class_started", { language, stage, section: sec, callId, at: Date.now() });
        }
      }
      return;
    }

    if (STAFF_ROLES.includes(user.role)) {
      const ok = await hostCall(res, user, callId, { rain }, rtc);
      // 👀 admin "Watch live classes" list updates at once
      if (ok && req.io) req.io.to("admin_room").emit("live_rooms_changed", { room: callId, live: true, at: Date.now() });
      // students waiting to move into this class (merge / unmerge) join now
      if (ok && req.io && type === "class") {
        req.io.emit("class_started", { language, stage, section: String(section || "").toUpperCase(), callId, at: Date.now() });
      }
      return;
    }
    return joinAsMember(res, user, callId, { rain, ...merge }, rtc);
  } catch (error) {
    console.error("Prepare call error:", error);
    res.status(502).json({ error: (error && error.message) || "Could not prepare the class" });
  }
};

// 🗣 Club: the club trainer opens it (only in trainer hours), students of that stage join
const prepareClub = async (req, res, user, { language, stage, modes, isAdmin, rtc }) => {
  if (rtc !== "livekit") {
    return res.status(426).json({ error: "Please update the Let's Speak app to join the club.", update: true });
  }
  const staff = STAFF_ROLES.includes(user.role);
  if (modes.assembly) {
    const msg = `${modes.assembly.title || "Special class"} today at ${modes.assembly.startTime}. Clubs are paused — join the special class.`;
    if (staff && !isAdmin) return res.status(409).json({ error: msg, assembly: true });
    if (!staff) return res.status(200).json({ callId: "", started: false, club: true, message: msg });
  }
  if (!club.isClubStage(stage)) {
    return res.status(400).json({ error: "Clubs are Stage 1 to Stage 5 only.", club: true });
  }
  const room = club.clubRoom(language, stage);
  if (staff) {
    if (!isAdmin) {
      const me = await User.findById(user._id).select("role language teacherStage teacherSection").lean();
      if (!club.isClubTrainer(me)) {
        return res.status(403).json({ error: "Only the club trainer can start a club." });
      }
      if ((normLanguage(me.language) || "English") !== language || normStage(me.teacherStage) !== stage) {
        return res.status(403).json({ error: `You are the trainer of ${club.clubLabel(me.language, me.teacherStage)}.` });
      }
      if (!club.inClubHours()) {
        return res.status(409).json({ error: `The club can be started only in club hours: ${club.hoursText()}.`, outsideHours: true });
      }
    }
    console.log(`🗣 CLUB TRAINER ${user.name || user._id} • ${club.clubLabel(language, stage)} → ${room}`);
    const ok = await hostCall(res, user, room, { club: true }, rtc);
    if (ok && req.io) {
      req.io.to("admin_room").emit("live_rooms_changed", { room, live: true, at: Date.now() });
      req.io.emit("club_live", { language, stage, room, at: Date.now() }); // students on the home screen see "Live" at once
    }
    return;
  }
  const me = await User.findById(user._id).select("role isDropout").lean();
  const clubs = require("./clubController");
  if (!(await clubs.mayJoinClub(me, language, stage))) {
    const own = me && !me.isDropout ? await clubs.accessStage(user._id, language) : null;
    return res.status(403).json({
      error: own
        ? `Your club is ${club.clubLabel(language, own)}.`
        : `You don't have ${language} club access. Your trainer or the admin can give it.`,
      club: true,
      noAccess: !own,
    });
  }
  return joinAsMember(res, user, room, { club: true }, rtc);
};

// Trainer / admin starts (or returns to) a call
const hostCall = async (res, user, callId, extra = {}, rtc = "stream") => {
  if (rtc === "livekit") {
    try {
      // 👥 CO-HOST: the room is already live (Sir started, the manager joins — or a
      //    trainer re-joins after a drop) → join it as it is, do NOT reset the classroom
      //    (mic rules / practice stay). Only the first host opens a fresh room.
      let live = false;
      try {
        live = await lk.isRoomLive(callId);
      } catch (_) {}
      if (live) {
        res.status(200).json({ callId, started: true, rtc: "livekit", coHost: true, ...extra });
        return true;
      }
      await lk.openRoom(callId); // fresh classroom: mics open, no practice
      res.status(200).json({ callId, started: true, rtc: "livekit", ...extra });
      return true;
    } catch (error) {
      console.error("LiveKit host error:", error);
      res.status(502).json({ error: (error && error.message) || "Could not start the class" });
      return false;
    }
  }
  try {
    const client = getStreamClient();
    const call = client.video.call("default", callId);
    const id = String(user._id);
    {
      // Make sure the trainer exists in Stream with the admin role
      await ensureUser(client, { id, name: user.name || "User", role: "admin" });
      // NOTE: do NOT change the call's video settings here. Stream Flutter 1.5
      // crashes ("Unexpected null value" in VideoSettingsResponse) when the
      // video settings are overridden. Audio-only is done in the apps instead
      // (they join with the camera OFF, so no camera permission is asked).
      const r = await call.getOrCreate({ data: { created_by_id: id } });
      if (r.call && r.call.backstage) await call.goLive().catch(() => {});
      // Trainer starts the class → fresh classroom state (mics open, no practice).
      // Also removes any broken (null) values left from earlier.
      if (r.call && r.call.custom && Object.keys(r.call.custom).length) {
        await call.update({ custom: {} }).catch((e) => console.error("Reset custom error:", e.message));
      }
      callState.set(callId, { started: true, ended: false, custom: {}, at: Date.now() }); // students join at once
      res.status(200).json({ callId, started: true, ...extra });
      return true;
    }
  } catch (error) {
    console.error("Host call error:", error);
    res.status(502).json({ error: (error && error.message) || "Could not prepare the class" });
    return false;
  }
};

// Students (and trainers in the principal class) may only join a call that is already live
const joinAsMember = async (res, user, callId, extra = {}, rtc = "stream") => {
  if (rtc === "livekit") {
    try {
      const started = await lk.isRoomLive(callId); // cached: 2,000 students = 1 request
      if (extra.assembly) assemblyLive.set(callId, { live: started, at: Date.now() });
      return res.status(200).json({ callId, started, rtc: "livekit", ...extra });
    } catch (error) {
      console.error("LiveKit join check error:", error);
      return res.status(502).json({ error: (error && error.message) || "Could not prepare the class" });
    }
  }
  try {
    const client = getStreamClient();
    const call = client.video.call("default", callId);
    const id = String(user._id);
    const streamRole = STAFF_ROLES.includes(user.role) ? "admin" : "user";

    // 🎙 Special class: answer "not started yet" from memory (no Stream call per student)
    const cached = extra.assembly ? assemblyLive.get(callId) : null;
    const cacheFresh = cached && Date.now() - cached.at < ASSEMBLY_CACHE_MS;
    if (cacheFresh && !cached.live) return res.status(200).json({ callId, started: false, ...extra });

    let ended = false;
    if (!(cacheFresh && cached.live)) {
      const st = await readCallState(call, callId); // cached + shared: not one Stream request per student
      if (!st.started && !st.ended) {
        if (extra.assembly) assemblyLive.set(callId, { live: false, at: Date.now() });
        return res.status(200).json({ callId, started: false, ...extra });
      }
      ended = st.ended;
      if (!ended && hasNull(st.custom)) {
        st.custom = withoutNulls(st.custom); // clean once, not by every student
        await call.update({ custom: st.custom }).catch((e) => console.error("Clean custom error:", e.message));
      }
    }
    if (extra.assembly && !(cacheFresh && cached.live)) assemblyLive.set(callId, { live: !ended, at: Date.now() });
    if (ended) return res.status(200).json({ callId, started: false, ...extra });

    // Add the student to the call as a member, so Stream lets them join
    // (a plain "user" may not be allowed to join/create calls on this app).
    // Batched (100 per Stream call) — strong enough for 2,500 joining together
    await ensureUser(client, { id, name: user.name || "User", role: streamRole });
    const memberError = await addMember(call, callId, id);
    return res.status(200).json({ callId, started: true, memberError, ...extra });
  } catch (error) {
    console.error("Join call error:", error);
    res.status(502).json({ error: (error && error.message) || "Could not prepare the class" });
  }
};

const forgetAssembly = () => {
  assemblyLive.clear();
  for (const k of callState.keys()) if (k.startsWith("assembly_")) callState.delete(k);
};

module.exports = {
  getStreamToken,
  prepareCall,
  forgetAssembly,
  _internal: { buildCallId, buildOfflineCallId, buildAssemblyCallId, assemblyLive, callState, readCallState },
};