// 🎙 SPECIAL CLASS ON → EVERYONE goes to Sir's class:
//   • English Stage 2 Stream E1 online student taps his normal "Join"
//   • Hindi Stage 5 student (Hindi levels 5+6+7 merged) taps "Join"
//   • offline Stage 1 student (top "Special class" card / Join)
//   • trainers (online, offline, Hindi level, merged) tap "Start class" → listeners in Sir's class
//   • Sir (admin) hosts; the manager joins the SAME class as co-host (controls mics)
//   • special class OFF → everybody back to their own class
process.env.JWT_SECRET = "test_secret_that_is_definitely_longer_than_32_chars";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/never-used";
process.env.LIVE_PROVIDER = "livekit";
process.env.LIVEKIT_URL = "wss://audio.example.com";
process.env.LIVEKIT_API_KEY = "APItestkey";
process.env.LIVEKIT_API_SECRET = "testsecret_testsecret_testsecret_1234";
const test = require("node:test");
const assert = require("node:assert/strict");

const lk = require("../utils/livekit");
const live = new Set();
let opened = 0;
lk._internal.setClient({
  listRooms: async (names) => names.filter((n) => live.has(n)).map((name) => ({ name })),
  createRoom: async ({ name }) => { opened++; live.add(name); return {}; },
  updateRoomMetadata: async () => ({}),
});
const pushes = [];
const push = require("../utils/push");
push.later = (fn) => fn();
push.toTopic = async (topic, msg) => pushes.push([topic, msg.title]);

const cm = require("../utils/classMode");
let modes = { rain: null, assembly: { active: true, title: "Surendra Sir Special Class", startTime: "05:30 PM", sessionKey: "s1" } };
cm.getModes = async () => modes;
const StageMerge = require("../Models/stageMerge");
StageMerge.find = () => ({ lean: async () => [] });
const SectionMerge = require("../Models/sectionMerge");
SectionMerge.findOne = () => ({ lean: async () => null, sort: () => ({ lean: async () => null }) });
SectionMerge.find = () => ({ lean: async () => [] });

const { prepareCall } = require("../Controllers/UserContollers/streamController");
const run = async (user, body) => {
  const out = {};
  const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } };
  await prepareCall({ user, body, rtc: "livekit", io: { emit() {}, to: () => ({ emit() {} }) } }, res);
  return out;
};

const me = { _id: "s1", name: "Me", role: "student", mode: "online", onlineSection: "A", englishAccess: { stage2: true } };
const ramu = { _id: "s2", name: "Ramu", role: "student", mode: "online", onlineSection: "", hindiAccess: { stage5: true } };
const ramesh = { _id: "s3", name: "Ramesh", role: "student", mode: "offline", englishAccess: { stage1: true } };
const hindiT = { _id: "t1", name: "Hindi L3 trainer", role: "teacher", language: "Hindi", mode: "online", teacherStage: "stage4" };
const engT = { _id: "t2", name: "E1 trainer", role: "teacher", language: "English", mode: "online", teacherStage: "stage2", teacherSection: "A" };
const offT = { _id: "t3", name: "Offline trainer", role: "teacher", language: "English", mode: "offline", teacherStage: "stage1" };
const sir = { _id: "a1", name: "Surendra Sir", role: "admin" };
const manager = { _id: "m1", name: "Manager", role: "manager" };

let sirRoom = "";
test("Sir starts → his class opens + ONE push 'Sir is LIVE now'", async () => {
  const r = await run(sir, { type: "assembly" });
  assert.equal(r.code, 200);
  assert.match(r.body.callId, /^assembly_s1_/);
  assert.equal(r.body.host, true);
  sirRoom = r.body.callId;
  assert.equal(pushes.filter(([, t]) => /LIVE now/.test(t)).length, 1);
});

test("case 1: English Stage 2 E1 student taps his normal Join → Sir's class (not his trainer's)", async () => {
  const r = await run(me, { language: "English", stage: "stage2", section: "a", type: "class" });
  assert.equal(r.body.callId, sirRoom);
  assert.equal(r.body.assembly, true);
  assert.equal(r.body.started, true);
});

test("case 2: Hindi Stage 5 student (levels 5+6+7) → Sir's class", async () => {
  const r = await run(ramu, { language: "Hindi", stage: "stage5", type: "class" });
  assert.equal(r.body.callId, sirRoom);
});

test("case 3: offline Stage 1 student → Sir's class too", async () => {
  const a = await run(ramesh, { type: "assembly" }); // top "Special class" card
  assert.equal(a.body.callId, sirRoom);
  const b = await run(ramesh, { language: "English", stage: "stage1", section: "none", type: "class" });
  assert.equal(b.body.callId, sirRoom);
});

test("trainers (Hindi level, English stream, offline) tap Start → listeners in Sir's class", async () => {
  for (const t of [hindiT, engT, offT]) {
    const r = await run(t, { language: t.language, stage: t.teacherStage, section: t.teacherSection || "none", type: "class" });
    assert.equal(r.body.callId, sirRoom, t.name);
    assert.equal(r.body.assembly, true);
    assert.ok(!r.body.host, `${t.name} must not be host`);
  }
});

test("manager joins → SAME class as co-host (nothing reset, no 2nd push)", async () => {
  const r = await run(manager, { type: "assembly" });
  assert.equal(r.body.callId, sirRoom);
  assert.equal(r.body.coHost, true);
  assert.equal(opened, 1);
  assert.equal(pushes.filter(([, t]) => /LIVE now/.test(t)).length, 1);
});

test("special class OFF → everyone back to their own class", async () => {
  modes = { rain: null, assembly: null };
  const r = await run(me, { language: "English", stage: "stage2", section: "a", type: "class" });
  assert.match(r.body.callId, /^english_stage2_seca_class_/);
  const t = await run(engT, { language: "English", stage: "stage2", section: "a", type: "class" });
  assert.match(t.body.callId, /^english_stage2_seca_class_/);
});
