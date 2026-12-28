// these tests check the admin Hindi stage merge itself → built-in Hindi levels off
process.env.HINDI_LEVELS = "off";
// 🎧 LiveKit audio classes: tokens, who may join which room, 2,000 students = 1 server request
process.env.JWT_SECRET = "test_secret_that_is_definitely_longer_than_32_chars";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/never-used";
process.env.LIVEKIT_URL = "wss://audio.example.com";
process.env.LIVEKIT_API_KEY = "APItestkey";
process.env.LIVEKIT_API_SECRET = "testsecret_testsecret_testsecret_1234";
const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const lk = require("../utils/livekit");
const { dateKey } = require("../utils/time");

const today = dateKey().split("-").reverse().join("");

test("join token: audio only, right room, trainer = admin", async () => {
  const t = await lk.joinToken({ userId: "u1", name: "Ravi", room: `english_stage1_seca_class_${today}_v3`, staff: false });
  const d = jwt.verify(t, process.env.LIVEKIT_API_SECRET);
  assert.equal(d.sub, "u1");
  assert.equal(d.name, "Ravi");
  assert.equal(d.video.room, `english_stage1_seca_class_${today}_v3`);
  assert.deepEqual(d.video.canPublishSources, ["microphone"]);
  assert.ok(!d.video.roomAdmin);
  assert.equal(JSON.parse(d.metadata).role, "user");
  const t2 = await lk.joinToken({ userId: "t1", name: "Trainer", room: "x_room", staff: true });
  const d2 = jwt.verify(t2, process.env.LIVEKIT_API_SECRET);
  assert.equal(d2.video.roomAdmin, true);
  assert.equal(JSON.parse(d2.metadata).role, "admin");
});

test("2,000 students asking 'is the class live?' → 1 LiveKit request", async () => {
  let calls = 0;
  lk._internal.setClient({
    listRooms: async (names) => {
      calls++;
      await new Promise((r) => setTimeout(r, 20));
      return [{ name: names[0] }];
    },
  });
  const room = `hindi_stage2_class_${today}_v3`;
  const r = await Promise.all(Array.from({ length: 2000 }, () => lk.isRoomLive(room)));
  assert.equal(calls, 1);
  assert.ok(r.every(Boolean));
});

test("trainer start → students see 'live' at once (no waiting for cache)", async () => {
  const room = `english_stage3_secb_class_${today}_v3`;
  lk._internal.setClient({ listRooms: async () => [], createRoom: async () => ({}), updateRoomMetadata: async () => ({}) });
  assert.equal(await lk.isRoomLive(room), false);
  await lk.openRoom(room);
  assert.equal(await lk.isRoomLive(room), true);
});

test("students may only join their own (or merged) section's room", async () => {
  require("../utils/classMode")._prime({ rain: null });
  const { _internal } = require("../Controllers/UserContollers/rtcController");
  const student = { role: "student", mode: "online", onlineSection: "A", englishAccess: { stage1: true, stage2: true, stage3: true }, hindiAccess: { stage1: true } };
  assert.equal(await _internal.mayJoin(student, `english_stage1_seca_class_${today}_v3`), true);
  assert.equal(await _internal.mayJoin(student, `hindi_stage1_class_${today}_v3`), true);
  assert.equal(await _internal.mayJoin(student, "english_stage1_seca_class_20200101_v3"), false); // old day
  assert.equal(await _internal.mayJoin({ role: "teacher" }, "anything_room"), true);
  assert.equal(await _internal.mayJoin(student, `offline_english_stage1_class_${today}_v3`), false);
  assert.equal(await _internal.mayJoin({ ...student, mode: "offline" }, `offline_english_stage1_class_${today}_v3`), true);
  // 🎓 promoted to stage 2 → stage 1 live class is closed, stage 2 open; dropout → nothing
  const promoted = { ...student, englishAccess: { stage2: true }, englishDone: { stage1: true } };
  assert.equal(await _internal.mayJoin(promoted, `english_stage1_seca_class_${today}_v3`), false);
  assert.equal(await _internal.mayJoin(promoted, `english_stage2_seca_class_${today}_v3`), true);
  assert.equal(await _internal.mayJoin({ ...student, isDropout: true }, `english_stage1_seca_class_${today}_v3`), false);
});

test("offline → online for some stages only: other stages stay offline", async () => {
  const cm = require("../utils/classMode");
  assert.deepEqual(cm.cleanStages(["Stage 3", "stage1", "x", 9, "1"]), ["stage1", "stage3"]);
  assert.deepEqual(cm.cleanStages([1, 2, 3, 4, 5, 6, 7]), []); // all = everyone
  assert.equal(cm.rainCovers({ active: true, stages: [] }, "stage5"), true);
  assert.equal(cm.rainCovers({ active: true, stages: ["stage1", "stage2"] }, "stage2"), true);
  assert.equal(cm.rainCovers({ active: true, stages: ["stage1", "stage2"] }, "stage3"), false);
  assert.equal(cm.rainCovers(null, "stage1"), false);

  cm._prime({ rain: { active: true, stages: ["stage1"] } });
  const { _internal } = require("../Controllers/UserContollers/rtcController");
  const off = { role: "student", mode: "offline", onlineSection: "", englishAccess: { stage1: true, stage2: true, stage3: true }, hindiAccess: { stage1: true } };
  assert.equal(await _internal.mayJoin(off, `offline_english_stage1_class_${today}_v3`), true);
  assert.equal(await _internal.mayJoin(off, `offline_english_stage2_class_${today}_v3`), false);
  cm.invalidate();
});

// 🔀 Hindi stage merge: Stage 1 merged into Stage 3 → a Stage 1 student may join Stage 3's room
test("hindi stage merge: guest-stage student may join the host stage's room (not others)", async () => {
  require("../utils/classMode")._prime({ rain: null });
  const StageMerge = require("../Models/stageMerge");
  const original = StageMerge.find;
  StageMerge.find = () => ({ lean: async () => [{ _id: "m1", language: "Hindi", hostStage: "stage3", guestStage: "stage1", isActive: true }] });
  try {
    const { _internal } = require("../Controllers/UserContollers/rtcController");
    const s1 = { role: "student", mode: "online", hindiAccess: { stage1: true } };
    assert.equal(await _internal.mayJoin(s1, `hindi_stage3_class_${today}_v3`), true); // merged → allowed
    assert.equal(await _internal.mayJoin(s1, `hindi_stage4_class_${today}_v3`), false); // not merged → no
    const s2 = { role: "student", mode: "online", hindiAccess: { stage2: true } };
    assert.equal(await _internal.mayJoin(s2, `hindi_stage3_class_${today}_v3`), false); // stage 2 not merged
  } finally {
    StageMerge.find = original;
  }
});