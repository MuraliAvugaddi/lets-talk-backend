// 🎙 SUNDAY SIMULATION — Surendra Sir's special class with 1,500 students
//   900 English online (Stage 1–7, streams E1–E5) + 300 offline + 300 Hindi (all levels)
//   + 52 trainers (English online / offline / Hindi) + Sir + manager
//   Every normal "Join" / "Start class" → ONE room (Sir's class). Students join with NO mic,
//   trainers may talk, Sir / manager host. "Mute everyone" mutes students only.
//   The server asks the audio server "is the class live?" only a few times (cached).
process.env.JWT_SECRET = "test_secret_that_is_definitely_longer_than_32_chars";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/never-used";
process.env.LIVE_PROVIDER = "livekit";
process.env.LIVEKIT_URL = "wss://audio.example.com";
process.env.LIVEKIT_API_KEY = "APItestkey";
process.env.LIVEKIT_API_SECRET = "testsecret_testsecret_testsecret_1234";
const test = require("node:test");
const assert = require("node:assert/strict");
const sdk = require("livekit-server-sdk");

// ---- fake audio server ----
const live = new Set();
let listCalls = 0;
let people = [];
const muted = [];
const permUpdates = [];
sdk.RoomServiceClient.prototype.listParticipants = async () => people;
sdk.RoomServiceClient.prototype.mutePublishedTrack = async (room, id) => {
  muted.push(id);
  return {};
};
sdk.RoomServiceClient.prototype.updateParticipant = async (room, id, o) => {
  permUpdates.push({ id, canPublish: o.permission.canPublish });
  return {};
};
sdk.RoomServiceClient.prototype.updateRoomMetadata = async () => ({});
const lk = require("../utils/livekit");
lk._internal.setClient({
  listRooms: async (names) => {
    listCalls++;
    return names.filter((n) => live.has(n)).map((name) => ({ name }));
  },
  createRoom: async ({ name }) => {
    live.add(name);
    return {};
  },
  updateRoomMetadata: async () => ({}),
  listParticipants: async () => people,
  mutePublishedTrack: async (room, id) => {
    muted.push(id);
    return {};
  },
  updateParticipant: async (room, id, o) => {
    permUpdates.push({ id, canPublish: o.permission.canPublish });
    return {};
  },
});
const pushes = [];
const push = require("../utils/push");
push.later = (fn) => fn();
push.toTopic = async (topic, msg) => pushes.push(msg.title);

const cm = require("../utils/classMode");
cm.getModes = async () => ({ rain: null, assembly: { active: true, title: "Surendra Sir Special Class", startTime: "05:30 AM", sessionKey: "sun" } });
const StageMerge = require("../Models/stageMerge");
StageMerge.find = () => ({ lean: async () => [] });
const SectionMerge = require("../Models/sectionMerge");
SectionMerge.findOne = () => ({ lean: async () => null, sort: () => ({ lean: async () => null }) });
SectionMerge.find = () => ({ lean: async () => [] });

const { prepareCall } = require("../Controllers/UserContollers/streamController");
const { roomToken: rtcToken, mute } = require("../Controllers/UserContollers/rtcController");
const call = async (fn, user, body) => {
  const out = {};
  const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } };
  await fn({ user, body, rtc: "livekit", io: { emit() {}, to: () => ({ emit() {} }) } }, res);
  return out;
};
const claims = (tok) => JSON.parse(Buffer.from(tok.split(".")[1], "base64url").toString());

// ---- 1,500 students + 52 trainers ----
const STAGES = ["stage1", "stage2", "stage3", "stage4", "stage5", "stage6", "stage7"];
const SECS = ["A", "B", "C", "D", "E"];
const students = [];
for (let i = 0; i < 900; i++) {
  const st = STAGES[i % 7];
  students.push({ u: { _id: `on${i}`, name: `Online ${i}`, role: "student", mode: "online", onlineSection: SECS[i % 5], englishAccess: { [st]: true } },
    b: { language: "English", stage: st, section: SECS[i % 5].toLowerCase(), type: "class" } });
}
for (let i = 0; i < 300; i++) {
  const st = STAGES[i % 7];
  students.push({ u: { _id: `off${i}`, name: `Offline ${i}`, role: "student", mode: "offline", englishAccess: { [st]: true } },
    b: { language: "English", stage: st, section: "none", type: "class" } });
}
for (let i = 0; i < 300; i++) {
  const st = STAGES[i % 7];
  students.push({ u: { _id: `hi${i}`, name: `Hindi ${i}`, role: "student", mode: "online", hindiAccess: { [st]: true } },
    b: { language: "Hindi", stage: st, type: "class" } });
}
const trainers = [];
for (let i = 0; i < 45; i++) {
  const st = STAGES[i % 7];
  trainers.push({ u: { _id: `tE${i}`, name: `Eng trainer ${i}`, role: "teacher", language: "English", mode: "online", teacherStage: st, teacherSection: SECS[i % 5] },
    b: { language: "English", stage: st, section: SECS[i % 5], type: "class" } });
}
for (let i = 0; i < 4; i++)
  trainers.push({ u: { _id: `tO${i}`, name: `Off trainer ${i}`, role: "teacher", language: "English", mode: "offline", teacherStage: STAGES[i] },
    b: { language: "English", stage: STAGES[i], section: "none", type: "class" } });
for (const st of ["stage1", "stage3", "stage5"])
  trainers.push({ u: { _id: `tH${st}`, name: `Hindi trainer ${st}`, role: "teacher", language: "Hindi", mode: "online", teacherStage: st },
    b: { language: "Hindi", stage: st, type: "class" } });
const sir = { _id: "sir", name: "Surendra Sir", role: "admin" };
const manager = { _id: "mgr", name: "Manager", role: "manager" };

let room = "";
const tokens = new Map();

test("students who tap Join BEFORE Sir starts → 'not started yet' (no empty room made)", async () => {
  const r = await call(prepareCall, students[0].u, students[0].b);
  assert.equal(r.code, 200);
  assert.equal(r.body.started, false);
  assert.equal(live.size, 0);
});

test("Sir starts → class opens, ONE 'LIVE now' push", async () => {
  const r = await call(prepareCall, sir, { type: "assembly" });
  assert.equal(r.code, 200);
  assert.equal(r.body.host, true);
  room = r.body.callId;
  assert.match(room, /^assembly_/);
  assert.equal(pushes.filter((t) => /LIVE/.test(t)).length, 1);
  const m = await call(prepareCall, manager, { type: "assembly" });
  assert.equal(m.body.callId, room);
  assert.equal(pushes.filter((t) => /LIVE/.test(t)).length, 1, "manager joining must not push again");
});

test("1,500 students (online E1–E5 all stages, offline, Hindi all levels) all land in Sir's ONE class", async () => {
  listCalls = 0;
  const t0 = Date.now();
  const wrong = [];
  // 1,500 at the same moment (like the 'Sir is live' wake-up)
  const results = await Promise.all(students.map((s) => call(prepareCall, s.u, s.b)));
  results.forEach((r, i) => {
    if (r.code !== 200 || r.body.callId !== room || r.body.started !== true) wrong.push([students[i].u._id, r.code, r.body && r.body.callId]);
  });
  assert.deepEqual(wrong.slice(0, 5), []);
  assert.ok(listCalls <= 3, `audio server asked ${listCalls}× (should be cached)`);
  console.log(`   1,500 prepare-calls in ${Date.now() - t0} ms, audio server asked ${listCalls}×`);
});

test("52 trainers (English online, offline, Hindi levels) tap Start → same class", async () => {
  for (const t of trainers) {
    const r = await call(prepareCall, t.u, t.b);
    assert.equal(r.code, 200, `${t.u._id} ${JSON.stringify(r.body)}`);
    assert.equal(r.body.callId, room, t.u._id);
  }
});

test("tokens: every student = listener (no mic), trainers may talk, Sir / manager host", async () => {
  const t0 = Date.now();
  for (const s of students) {
    const r = await call(rtcToken, s.u, { room });
    assert.equal(r.code, 200, `${s.u._id} ${JSON.stringify(r.body)}`);
    const c = claims(r.body.token);
    assert.equal(c.video.canPublish, false, s.u._id);
    assert.equal(c.video.canPublishData, true); // raise hand works
    tokens.set(s.u._id, c);
  }
  for (const t of trainers) {
    const r = await call(rtcToken, t.u, { room });
    assert.equal(r.code, 200);
    const c = claims(r.body.token);
    assert.equal(c.video.canPublish, true, t.u._id);
    const meta = JSON.parse(c.metadata);
    assert.equal(meta.role, "admin"); // old student apps play their voice fully
    assert.equal(meta.sirTrainer, true);
    assert.notEqual(c.video.roomAdmin, true, "trainers get no host powers in Sir's class");
    tokens.set(t.u._id, c);
  }
  for (const a of [sir, manager]) {
    const r = await call(rtcToken, a, { room });
    assert.equal(claims(r.body.token).video.canPublish, true);
  }
  console.log(`   1,554 tokens in ${Date.now() - t0} ms`);
});

test("only Sir / manager control the class — a trainer can't 'mute everyone'", async () => {
  const r = await call(mute, trainers[0].u, { room, all: true });
  assert.equal(r.code, 403);
});

test("Sir allows 5 students → only those 5 get a mic (others untouched)", async () => {
  const meta = (id) => JSON.stringify(JSON.parse(tokens.get(id).metadata));
  people = [
    ...students.map((s) => ({ identity: s.u._id, metadata: meta(s.u._id), permission: { canPublish: false } })),
    ...trainers.map((t) => ({ identity: t.u._id, metadata: meta(t.u._id), permission: { canPublish: true } })),
    { identity: "sir", metadata: '{"role":"admin"}', permission: { canPublish: true } },
  ];
  permUpdates.length = 0;
  const allowed = ["on1", "on2", "off3", "hi4", "hi5"];
  const r = await lk.applyAssemblyMics(room, { state: JSON.stringify({ micLocked: true, allowed }) });
  assert.equal(r.changed, 5);
  assert.deepEqual(permUpdates.map((u) => u.id).sort(), [...allowed].sort());
  assert.ok(permUpdates.every((u) => u.canPublish));
  for (const id of allowed) assert.equal(lk.mayTalk(room, id), true);
  assert.equal(lk.mayTalk(room, "on7"), false);
});

test("Sir taps 'Mute everyone' → the 5 talking students muted, 3 talking trainers keep talking", async () => {
  const { TrackType } = sdk;
  const talking = [{ type: TrackType.AUDIO, muted: false, sid: "TR" }];
  people = people.map((p) =>
    ["on1", "on2", "off3", "hi4", "hi5", "tE0", "tE1", "tHstage5", "sir"].includes(p.identity) ? { ...p, tracks: talking } : { ...p, tracks: [] }
  );
  muted.length = 0;
  const r = await call(mute, sir, { room, all: true });
  assert.equal(r.code, 200);
  assert.equal(r.body.muted, 5);
  assert.deepEqual(muted.sort(), ["hi4", "hi5", "off3", "on1", "on2"]);
});