// =====================================================
// 🎧 LIVEKIT — our OWN audio-class server (replaces Stream, no per-minute bill)
//
// Render → Environment:
//   LIVE_PROVIDER=livekit                (stream = old apps / Stream, the default)
//   LIVEKIT_URL=wss://audio.yourdomain.com
//   LIVEKIT_API_KEY=...                  (from livekit.yaml on the audio server)
//   LIVEKIT_API_SECRET=...
//
// Rooms are named exactly like the old Stream calls
// (english_stage1_seca_class_20261021_v3 …), so attendance, merges,
// practice and the principal class all keep working unchanged.
// =====================================================
const { AccessToken, RoomServiceClient, TrackSource, TrackType } = require("livekit-server-sdk");

const isConfigured = () =>
  !!(process.env.LIVEKIT_URL && process.env.LIVEKIT_API_KEY && process.env.LIVEKIT_API_SECRET);

const provider = () => (String(process.env.LIVE_PROVIDER || "stream").toLowerCase() === "livekit" ? "livekit" : "stream");

// wss://audio.x.com → https://audio.x.com (server API uses HTTP)
const httpUrl = () => String(process.env.LIVEKIT_URL || "").replace(/^ws(s?):\/\//i, "http$1://");

let svc = null;
const rooms = () => {
  if (!isConfigured()) throw new Error("LiveKit is not set up (LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET)");
  if (!svc) svc = new RoomServiceClient(httpUrl(), process.env.LIVEKIT_API_KEY, process.env.LIVEKIT_API_SECRET);
  return svc;
};

// ---------- is the class live? (cached: 2,000 students = 1 request) ----------
const roomState = new Map(); // name → { started, at }
const inflight = new Map(); // name → Promise
const LIVE_TTL_MS = 10000;
const WAIT_TTL_MS = 4000;

const isRoomLive = async (name) => {
  const c = roomState.get(name);
  if (c && Date.now() - c.at < (c.started ? LIVE_TTL_MS : WAIT_TTL_MS)) return c.started;
  if (inflight.has(name)) return inflight.get(name);
  const p = (async () => {
    try {
      const list = await rooms().listRooms([name]);
      const started = Array.isArray(list) && list.some((r) => r.name === name);
      roomState.set(name, { started, at: Date.now() });
      return started;
    } finally {
      inflight.delete(name);
    }
  })();
  inflight.set(name, p);
  return p;
};

// 🧩 multi-core: class started / ended → every worker knows at once
const bus = require("./clusterBus");
bus.on("livekit.markRoom", ({ name, started }) => roomState.set(name, { started, at: Date.now() }));
const markRoom = (name, started) => bus.publish("livekit.markRoom", { name, started });
bus.on("livekit.assemblyMic", ({ room, locked, allowed }) =>
  assemblyMic.set(room, { locked, allowed: new Set(allowed || []), at: Date.now() })
);

setInterval(() => {
  const old = Date.now() - 10 * 60 * 1000;
  for (const [k, v] of roomState) if (v.at < old) roomState.delete(k);
}, 5 * 60 * 1000).unref();

// ---------- trainer / admin starts the class ----------
// A fresh classroom every start (mics open, no practice) — same as before.
const openRoom = async (name) => {
  await rooms().createRoom({
    name,
    emptyTimeout: 15 * 60, // nobody joined for 15 min → room closes
    departureTimeout: 5 * 60, // everyone left → closes after 5 min (a trainer's quick reconnect keeps it)
    maxParticipants: 0, // no limit
  });
  await rooms().updateRoomMetadata(name, "{}").catch(() => {});
  markRoom(name, true);
};

const closeRoom = async (name) => {
  markRoom(name, false);
  await rooms().deleteRoom(name).catch((e) => {
    if (!/not.?found/i.test(String(e && e.message))) throw e;
  });
};

// ---------- join token (one room, audio only) ----------
// observer = admin/manager watching from the admin portal: cannot speak, and VISIBLE
//   by name so students see "👀 Manager <name> joined the class" (no more secret join)
// observer + speak = admin talks: mic allowed, NOT hidden (LiveKit only sends the voice
//   of visible people) — the trainer & student apps still never show "observer_…" people
// 👀 Every admin phone / laptop gets its OWN observer identity
//   (observer_<userId>_<random>), so 3–5 admins — even on the same admin
//   login — can listen to the same class together. With one shared identity
//   LiveKit threw the first admin out when the second one joined.
const observerIdentity = (userId) =>
  `observer_${String(userId)}_${require("crypto").randomBytes(3).toString("hex")}`;

// =====================================================
// 🎙 SIR'S SPECIAL CLASS — students & trainers are LISTENERS
//  500+ people each sending a (muted) mic made every phone set up hundreds of
//  audio tracks → "track not bound after timeout" → 40% of phones lost Sir's voice
//  (27 Dec: 211 of 518). Now only Sir / managers send audio; a student gets mic
//  permission only when Sir allows them (or opens all mics). Rules come from the
//  host app's room state { micLocked, allowed: [userId…] } and are kept in memory
//  on every worker.
// =====================================================
const assemblyMic = new Map(); // room → { locked, allowed:Set, at }
const micRuleOf = (room) => assemblyMic.get(room) || { locked: true, allowed: new Set() };
const mayTalk = (room, userId) => {
  const r = micRuleOf(room);
  return !r.locked || r.allowed.has(String(userId));
};
const parseMicRule = (custom) => {
  try {
    const st = custom && custom.state;
    const m = typeof st === "string" ? JSON.parse(st) : st;
    if (!m || typeof m !== "object") return null;
    return { locked: m.micLocked !== false, allowed: (Array.isArray(m.allowed) ? m.allowed : []).map(String) };
  } catch (_) {
    return null;
  }
};

// role: "trainer" = a trainer in Sir's special class → may always talk, never auto-muted
const joinToken = async ({ userId, name, room, staff, observer = false, speak = false, identity = "", listener = false, role = "" }) => {
  const at = new AccessToken(process.env.LIVEKIT_API_KEY, process.env.LIVEKIT_API_SECRET, {
    identity: observer ? identity || observerIdentity(userId) : String(userId),
    name: name || "User",
    // apps read "admin" = trainer. A trainer in Sir's class is sent as "admin" too (so the
    // student apps ALREADY on the Play Store play their voice at full volume and show them as
    // trainers) + sirTrainer:true, so the server knows not to mute them with "Mute everyone".
    metadata: JSON.stringify(
      role === "trainer" && !observer && !staff
        ? { role: "admin", sirTrainer: true }
        : { role: observer ? "observer" : staff ? "admin" : role || "user" }
    ),
    ttl: "6h",
  });
  at.addGrant({
    roomJoin: true,
    room,
    canSubscribe: true,
    canPublish: listener ? !!speak : !observer || !!speak,
    canPublishData: !observer, // raise hand / chat still work for listeners
    canPublishSources: [TrackSource.MICROPHONE], // 🎧 audio only — nobody can send video
    canUpdateOwnMetadata: false,
    roomAdmin: !!staff && !observer,
    // 👀 manager watching: VISIBLE with their name → the student app shows
    //    "Manager <name> joined the class" (they still can't talk until Speak)
    hidden: false,
  });
  return at.toJwt();
};

// ---------- 🎙 admin who was listening wants to TALK (or go quiet again) ----------
// speak=true  → mic allowed. The voice reaches everyone, but the trainer & student
//               apps never SHOW "observer_…" people (no name, no photo, no count).
//               (hidden must be off while talking, or LiveKit doesn't send the voice)
// speak=false → mic removed (still visible as watching)
const setObserverSpeaking = async (room, userId, name, speak, identity = "") => {
  let id = String(identity || "");
  const mine = `observer_${String(userId)}`;
  if (!id.startsWith(mine)) {
    // old app: find this admin's observer in the room
    const list = await rooms().listParticipants(room);
    const p = (list || []).find((x) => x.identity === mine || String(x.identity).startsWith(`${mine}_`));
    if (!p) throw new Error("participant not found");
    id = p.identity;
  }
  return rooms().updateParticipant(room, id, {
    name: name || "Admin",
    metadata: JSON.stringify({ role: "observer" }),
    permission: {
      canSubscribe: true,
      canPublish: !!speak,
      canPublishData: !!speak,
      canPublishSources: [TrackSource.MICROPHONE],
      canUpdateMetadata: false,
      hidden: false, // 👀 always visible — students see "Manager <name> is watching"
    },
  });
};

// ---------- 👀 how many admins are listening in this room ----------
const countObservers = async (room) => {
  const list = await rooms().listParticipants(room);
  return (list || []).filter((p) => String(p.identity).startsWith("observer_")).length;
};

// ---------- 🔍 who is in the room and who is sending sound (admin check) ----------
const roomCheck = async (room) => {
  const list = await rooms().listParticipants(room);
  return (list || []).map((p) => ({
    identity: p.identity,
    name: p.name,
    hidden: !!(p.permission && p.permission.hidden),
    canPublish: !!(p.permission && p.permission.canPublish),
    audio: (p.tracks || [])
      .filter((t) => t.type === TrackType.AUDIO)
      .map((t) => ({ muted: !!t.muted, sid: t.sid })),
  }));
};

// ---------- every class that is running right now ----------
const listLiveRooms = async () => {
  const list = await rooms().listRooms();
  return (list || []).map((r) => ({
    name: r.name,
    participants: Number(r.numParticipants || 0),
    startedAt: r.creationTime ? new Date(Number(r.creationTime) * 1000) : null,
  }));
};

// ---------- trainer controls ----------
const setRoomState = (room, custom) => rooms().updateRoomMetadata(room, JSON.stringify(custom || {}));

const removeUser = (room, identity) => rooms().removeParticipant(room, String(identity));

const muteAudioOf = async (room, info) => {
  const tracks = (info && info.tracks) || [];
  await Promise.all(
    tracks
      .filter((t) => t.type === TrackType.AUDIO && !t.muted)
      .map((t) => rooms().mutePublishedTrack(room, info.identity, t.sid, true).catch(() => {}))
  );
};

const muteUsers = async (room, identities) => {
  for (const id of identities) {
    if (String(id).startsWith("observer_")) continue; // never mute the admin / principal
    const info = await rooms().getParticipant(room, String(id)).catch(() => null);
    if (info) await muteAudioOf(room, info);
  }
};

const muteAllExcept = async (room, keepIdentity) => {
  const list = await rooms().listParticipants(room);
  const isSirTrainer = (p) => {
    try {
      const m = JSON.parse(p.metadata || "{}");
      return m.sirTrainer === true || m.role === "trainer";
    } catch (_) {
      return false;
    }
  };
  const talking = list.filter(
    (p) =>
      p.identity !== String(keepIdentity) &&
      !String(p.identity).startsWith("observer_") && // the admin / principal is never muted by "mute all"
      !isSirTrainer(p) && // 🎙 Sir's class: "Mute everyone" = students; trainers keep talking
      (p.tracks || []).some((t) => t.type === TrackType.AUDIO && !t.muted)
  );
  await Promise.all(talking.map((p) => muteAudioOf(room, p)));
  return talking.length;
};

/** Sir changed the mic rules → remember them (all workers) and give / take mic permission now */
const applyAssemblyMics = async (room, custom) => {
  const rule = parseMicRule(custom);
  if (!rule) return { changed: 0 };
  bus.publish("livekit.assemblyMic", { room, locked: rule.locked, allowed: rule.allowed });
  const allowed = new Set(rule.allowed);
  const list = (await rooms().listParticipants(room)) || [];
  const jobs = [];
  for (const p of list) {
    const id = String(p.identity || "");
    if (id.startsWith("observer_")) continue; // Sir / managers listening
    let role = "";
    try {
      role = JSON.parse(p.metadata || "{}").role || "";
    } catch (_) {}
    if (role === "admin" || role === "trainer") continue; // host / co-host / trainers keep their mic
    const want = !rule.locked || allowed.has(id);
    const has = !!(p.permission && p.permission.canPublish);
    if (want === has) continue;
    jobs.push(() =>
      rooms()
        .updateParticipant(room, id, {
          permission: {
            canSubscribe: true,
            canPublish: want,
            canPublishData: true,
            canPublishSources: [TrackSource.MICROPHONE],
            canUpdateMetadata: false,
            hidden: false,
          },
        })
        .catch((e) => console.error("Mic permission error:", id, e.message))
    );
  }
  for (let i = 0; i < jobs.length; i += 20) await Promise.all(jobs.slice(i, i + 20).map((j) => j())); // 20 at a time
  return { changed: jobs.length };
};

module.exports = {
  mayTalk,
  parseMicRule,
  applyAssemblyMics,
  roomCheck,
  setObserverSpeaking,
  isConfigured,
  provider,
  isRoomLive,
  markRoom,
  openRoom,
  closeRoom,
  joinToken,
  listLiveRooms,
  countObservers,
  setRoomState,
  removeUser,
  muteUsers,
  muteAllExcept,
  _internal: { roomState, setClient: (c) => (svc = c) },
};
