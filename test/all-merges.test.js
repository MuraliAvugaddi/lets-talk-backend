// 🔀 EVERY MERGE CASE (LiveKit) — Venkat's list, 29 Dec:
//  A) English online stream merge: E2 → E1 (Stage 1). E1 + E2 students and BOTH
//     trainers in ONE class; whichever trainer comes first starts it.
//  B) Rain day, offline Stage 2 → offline Stage 1: both offline trainers + students in one class.
//  C) Rain day, offline Stage 3 trainer absent → offline Stage 3 students into the
//     ONLINE Stage 3 stream E3 (C) class; the offline trainer may still join.
//  D) Hindi levels (3 trainers): 1+2 → Stage 1, 3+4 → Stage 3, 5+6+7 → Stage 5.
process.env.JWT_SECRET = "test_secret_that_is_definitely_longer_than_32_chars";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/never-used";
process.env.LIVE_PROVIDER = "livekit";
process.env.LIVEKIT_URL = "wss://audio.example.com";
process.env.LIVEKIT_API_KEY = "APItestkey";
process.env.LIVEKIT_API_SECRET = "testsecret_testsecret_testsecret_1234";
delete process.env.HINDI_LEVELS; // levels ON (default)
const test = require("node:test");
const assert = require("node:assert/strict");

const lk = require("../utils/livekit");
const live = new Set();
const opens = [];
lk._internal.setClient({
  listRooms: async (names) => names.filter((n) => live.has(n)).map((name) => ({ name })),
  createRoom: async ({ name }) => { opens.push(name); live.add(name); return {}; },
  updateRoomMetadata: async () => ({}),
});
const cm = require("../utils/classMode");
cm.getModes = async () => ({ rain: { active: true, stages: ["stage1", "stage2", "stage3"], note: "Heavy rain" }, assembly: null });

const StageMerge = require("../Models/stageMerge");
const stageRows = [
  { _id: "m1", language: "English", mode: "offline", hostMode: "offline", guestStage: "stage2", hostStage: "stage1", isActive: true },
  { _id: "m2", language: "English", mode: "offline", hostMode: "online", hostSection: "C", guestStage: "stage3", hostStage: "stage3", isActive: true },
];
StageMerge.find = (q = {}) => ({ lean: async () => stageRows.filter((r) => !q.language || r.language === q.language) });
const SectionMerge = require("../Models/sectionMerge");
const secRows = [{ _id: "s1", language: "English", stage: "stage1", guestSection: "B", hostSection: "A", isActive: true }];
const pick = (q) => secRows.filter((r) => Object.entries(q).every(([k, v]) => r[k] === v));
SectionMerge.findOne = (q) => ({ lean: async () => pick(q)[0] || null });
SectionMerge.find = (q) => ({ lean: async () => pick(q) });

const { prepareCall } = require("../Controllers/UserContollers/streamController");
const run = async (user, body) => {
  const out = {};
  const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } };
  await prepareCall({ user, body, rtc: "livekit", io: { emit() {}, to: () => ({ emit() {} }) } }, res);
  return out;
};
const stu = (id, extra) => ({ _id: id, name: id, role: "student", ...extra });
const tr = (id, extra) => ({ _id: id, name: id, role: "teacher", ...extra });
const room = (r) => r.body && r.body.callId;

// ---------------- A) online stream merge E2 → E1 ----------------
test("A1 E2 trainer WITHOUT 'join merged' → told to join E1's class (or unmerge)", async () => {
  const r = await run(tr("tE2", { language: "English", mode: "online", teacherStage: "stage1", teacherSection: "B" }),
    { language: "English", stage: "stage1", section: "B", type: "class" });
  assert.equal(r.code, 409);
  assert.equal(r.body.canJoinMerged, true);
});
test("A2 E2 trainer joins merged FIRST → E1 class opens; she teaches", async () => {
  const r = await run(tr("tE2", { language: "English", mode: "online", teacherStage: "stage1", teacherSection: "B" }),
    { language: "English", stage: "stage1", section: "B", type: "class", joinMerged: true });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.match(room(r), /^english_stage1_seca_class_/);
  assert.equal(r.body.started, true);
});
test("A3 E1 and E2 students → the SAME E1 class", async () => {
  for (const sec of ["A", "B"]) {
    const r = await run(stu(`s${sec}`, { mode: "online", onlineSection: sec, englishAccess: { stage1: true } }),
      { language: "English", stage: "stage1", section: sec, type: "class" });
    assert.match(room(r), /^english_stage1_seca_class_/, sec);
    assert.equal(r.body.started, true);
  }
});
test("A4 E1 trainer comes later → joins the same live class (co-host, nothing reset)", async () => {
  const before = opens.length;
  const r = await run(tr("tE1", { language: "English", mode: "online", teacherStage: "stage1", teacherSection: "A" }),
    { language: "English", stage: "stage1", section: "A", type: "class" });
  assert.match(room(r), /^english_stage1_seca_class_/);
  assert.equal(r.body.coHost, true);
  assert.equal(opens.length, before);
});

// ---------------- B) rain day: offline Stage 2 → offline Stage 1 ----------------
test("B1 offline Stage 2 trainer joins merged first → offline Stage 1 class opens", async () => {
  const r = await run(tr("tOff2", { language: "English", mode: "offline", teacherStage: "stage2" }),
    { language: "English", stage: "stage2", section: "none", type: "class", joinMerged: true });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.match(room(r), /^offline_english_stage1_class_/);
});
test("B2 offline Stage 1 + Stage 2 students → same offline Stage 1 class", async () => {
  for (const st of ["stage1", "stage2"]) {
    const r = await run(stu(`off_${st}`, { mode: "offline", englishAccess: { [st]: true } }),
      { language: "English", stage: st, section: "none", type: "class" });
    assert.match(room(r), /^offline_english_stage1_class_/, st);
  }
});
test("B3 offline Stage 1 trainer → same class (co-host)", async () => {
  const r = await run(tr("tOff1", { language: "English", mode: "offline", teacherStage: "stage1" }),
    { language: "English", stage: "stage1", section: "none", type: "class" });
  assert.match(room(r), /^offline_english_stage1_class_/);
  assert.equal(r.body.coHost, true);
});

// ---------------- C) rain day: offline Stage 3 → ONLINE Stage 3 stream E3 ----------------
test("C1 online E3 trainer starts her normal class", async () => {
  const r = await run(tr("tOnC", { language: "English", mode: "online", teacherStage: "stage3", teacherSection: "C" }),
    { language: "English", stage: "stage3", section: "C", type: "class" });
  assert.match(room(r), /^english_stage3_secc_class_/);
});
test("C2 offline Stage 3 students → the online E3 class", async () => {
  const r = await run(stu("off3", { mode: "offline", englishAccess: { stage3: true } }),
    { language: "English", stage: "stage3", section: "none", type: "class" });
  assert.match(room(r), /^english_stage3_secc_class_/);
  assert.equal(r.body.started, true);
});
test("C3 online E3 students stay in their class (same room)", async () => {
  const r = await run(stu("onC", { mode: "online", onlineSection: "C", englishAccess: { stage3: true } }),
    { language: "English", stage: "stage3", section: "C", type: "class" });
  assert.match(room(r), /^english_stage3_secc_class_/);
});
test("C4 offline Stage 3 trainer comes after all → joins the online E3 class (teaches too)", async () => {
  const r = await run(tr("tOff3", { language: "English", mode: "offline", teacherStage: "stage3" }),
    { language: "English", stage: "stage3", section: "none", type: "class", joinMerged: true });
  assert.match(room(r), /^english_stage3_secc_class_/);
  assert.equal(r.body.coHost, true);
});

// ---------------- D) Hindi levels (3 trainers) ----------------
test("D1 Hindi students: 1,2 → Stage 1 • 3,4 → Stage 3 • 5,6,7 → Stage 5", async () => {
  const want = { stage1: "stage1", stage2: "stage1", stage3: "stage3", stage4: "stage3", stage5: "stage5", stage6: "stage5", stage7: "stage5" };
  for (const [st, host] of Object.entries(want)) {
    const r = await run(stu(`h_${st}`, { mode: "online", hindiAccess: { [st]: true } }), { language: "Hindi", stage: st, type: "class" });
    assert.match(room(r), new RegExp(`^hindi_${host}_class_`), st);
  }
});
test("D2 Hindi Stage 4 trainer (level 3+4) starts → Stage 3 level class, no waiting", async () => {
  const r = await run(tr("tH4", { language: "Hindi", mode: "online", teacherStage: "stage4" }), { language: "Hindi", stage: "stage4", type: "class" });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.match(room(r), /^hindi_stage3_class_/);
});
test("D3 Hindi Stage 3 trainer later → same level class (co-host)", async () => {
  const r = await run(tr("tH3", { language: "Hindi", mode: "online", teacherStage: "stage3" }), { language: "Hindi", stage: "stage3", type: "class" });
  assert.match(room(r), /^hindi_stage3_class_/);
  assert.equal(r.body.coHost, true);
});