// ▶ Manager starts a class before the trainer → same room the trainer + students use
process.env.JWT_SECRET = "test_secret_that_is_definitely_longer_than_32_chars";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/never-used";
const test = require("node:test");
const assert = require("node:assert/strict");
const lk = require("../utils/livekit");
const merges = {
  s: require("../Controllers/UserContollers/sectionMergeController"),
  h: require("../Controllers/UserContollers/hindiStageMergeController"),
  e: require("../Controllers/UserContollers/englishStageMergeController"),
};

test("manager opens today's Stage 2 E1 room; trainer later joins the same room", async () => {
  const saved = { provider: lk.provider, isConfigured: lk.isConfigured, isRoomLive: lk.isRoomLive, openRoom: lk.openRoom };
  const sEff = merges.s.effectiveSection, eEff = merges.e.effectiveEnglishStage;
  const opened = [];
  lk.provider = () => "livekit";
  lk.isConfigured = () => true;
  lk.isRoomLive = async () => false;
  lk.openRoom = async (n) => opened.push(n);
  merges.s.effectiveSection = async (st, sec) => ({ section: sec });
  merges.e.effectiveEnglishStage = async (st) => ({ stage: st });
  delete require.cache[require.resolve("../Controllers/UserContollers/streamController")];
  const sc = require("../Controllers/UserContollers/streamController");
  try {
    const r = { code: 200 };
    r.status = (c) => ((r.code = c), r);
    r.json = (b) => ((r.body = b), r);
    await sc.adminStart({ body: { language: "English", stage: "stage2", section: "A" }, user: { name: "Jansi" } }, r);
    assert.equal(r.code, 200);
    const trainerRoom = sc._internal.buildCallId({ language: "English", stage: "stage2", section: "A", type: "class" });
    assert.equal(r.body.room, trainerRoom); // the room the trainer's Start + students' Join use
    assert.deepEqual(opened, [trainerRoom]);
  } finally {
    Object.assign(lk, saved);
    merges.s.effectiveSection = sEff;
    merges.e.effectiveEnglishStage = eEff;
    delete require.cache[require.resolve("../Controllers/UserContollers/streamController")];
  }
});

test("manager starts a 1:1 class → the student's own room", async () => {
  const saved = { provider: lk.provider, isConfigured: lk.isConfigured, isRoomLive: lk.isRoomLive, openRoom: lk.openRoom };
  const User = require("../Models/users");
  const fo = User.findOne;
  const opened = [];
  lk.provider = () => "livekit";
  lk.isConfigured = () => true;
  lk.isRoomLive = async () => false;
  lk.openRoom = async (n) => opened.push(n);
  const id = "64b000000000000000000001";
  User.findOne = () => ({
    select: () => ({
      lean: async () => ({ _id: id, name: "Murali", oneToOne: { on: true, language: "English", trainerName: "ramesh", start: "05:30", end: "07:00" }, englishAccess: [] }),
    }),
  });
  delete require.cache[require.resolve("../Controllers/UserContollers/streamController")];
  const sc = require("../Controllers/UserContollers/streamController");
  try {
    const r = { code: 200 };
    r.status = (c) => ((r.code = c), r);
    r.json = (b) => ((r.body = b), r);
    await sc.adminStart({ body: { oneStudentId: id }, user: { name: "Jansi" } }, r);
    assert.equal(r.code, 200);
    assert.equal(r.body.kind, "one");
    assert.equal(r.body.room, require("../utils/oneToOne").roomFor("English", id));
    assert.deepEqual(opened, [r.body.room]);
  } finally {
    Object.assign(lk, saved);
    User.findOne = fo;
    delete require.cache[require.resolve("../Controllers/UserContollers/streamController")];
  }
});

test("manager starts a speaking club → today's club room (members + club trainer use it)", async () => {
  const saved = { provider: lk.provider, isConfigured: lk.isConfigured, isRoomLive: lk.isRoomLive, openRoom: lk.openRoom };
  const cm = require("../Controllers/UserContollers/clubMergeController");
  const eff = cm.effectiveClubStage;
  const opened = [];
  lk.provider = () => "livekit";
  lk.isConfigured = () => true;
  lk.isRoomLive = async () => false;
  lk.openRoom = async (n) => opened.push(n);
  cm.effectiveClubStage = async (l, st) => ({ stage: st, mergedInto: null });
  delete require.cache[require.resolve("../Controllers/UserContollers/streamController")];
  const sc = require("../Controllers/UserContollers/streamController");
  try {
    const r = { code: 200 };
    r.status = (c) => ((r.code = c), r);
    r.json = (b) => ((r.body = b), r);
    await sc.adminStart({ body: { type: "club", language: "Hindi", stage: "stage3" }, user: { name: "Jansi" } }, r);
    assert.equal(r.code, 200);
    assert.equal(r.body.kind, "club");
    assert.equal(r.body.room, require("../utils/club").clubRoom("Hindi", "stage3"));
    assert.deepEqual(opened, [r.body.room]);
  } finally {
    Object.assign(lk, saved);
    cm.effectiveClubStage = eff;
    delete require.cache[require.resolve("../Controllers/UserContollers/streamController")];
  }
});