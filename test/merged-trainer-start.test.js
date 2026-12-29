// 👥 Merged class: EITHER trainer may start it. The guest trainer (e.g. Hindi
// Stage 4 merged into Stage 3) no longer waits for the host trainer — she opens
// the shared class; the host trainer joins later (nothing is reset).
process.env.HINDI_LEVELS = "off";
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

const cm = require("../utils/classMode");
cm.getModes = async () => ({ rain: null, assembly: null });

const StageMerge = require("../Models/stageMerge");
StageMerge.find = () => ({ lean: async () => [{ _id: "m1", language: "Hindi", hostStage: "stage3", guestStage: "stage4", isActive: true }] });

const { prepareCall } = require("../Controllers/UserContollers/streamController");
const events = [];
const io = { emit: (e, p) => events.push([e, p]), to: () => ({ emit: () => {} }) };
const run = async (user, body) => {
  const out = {};
  const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } };
  await prepareCall({ user, body, rtc: "livekit", io }, res);
  return out;
};

const stage3Trainer = { _id: "t3", name: "Stage3 Mam", role: "teacher", language: "Hindi", mode: "online", teacherStage: "stage3" };
const stage4Trainer = { _id: "t4", name: "Stage4 Mam", role: "teacher", language: "Hindi", mode: "online", teacherStage: "stage4" };

test("guest trainer starts the merged class first → room opens (no 'has not started yet')", async () => {
  const r = await run(stage4Trainer, { language: "Hindi", stage: "stage4", type: "class", joinMerged: true });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.match(r.body.callId, /^hindi_stage3_class_/); // the SHARED (host) class
  assert.equal(r.body.started, true);
  assert.equal(r.body.coTrainer, true);
  assert.equal(opened, 1);
  // students of BOTH stages are told the class started
  const stages = events.filter(([e]) => e === "class_started").map(([, p]) => p.stage).sort();
  assert.deepEqual(stages, ["stage3", "stage4"]);
});

test("host trainer comes later → joins the SAME live class, nothing reset", async () => {
  const r = await run(stage3Trainer, { language: "Hindi", stage: "stage3", type: "class" });
  assert.equal(r.code, 200);
  assert.match(r.body.callId, /^hindi_stage3_class_/);
  assert.equal(r.body.coHost, true); // joined as it is
  assert.equal(opened, 1); // not opened again
});

test("guest trainer re-joins after a drop → same class, still no reset", async () => {
  const r = await run(stage4Trainer, { language: "Hindi", stage: "stage4", type: "class", joinMerged: true });
  assert.equal(r.code, 200);
  assert.equal(r.body.coHost, true);
  assert.equal(opened, 1);
});
