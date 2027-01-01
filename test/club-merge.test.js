// 🗣 Club merge: Stage 1 club trainer absent → Stage 1 members join the Stage 2 club
process.env.JWT_SECRET = "test_secret_that_is_definitely_longer_than_32_chars";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/never-used";
const test = require("node:test");
const assert = require("node:assert/strict");
const ClubMerge = require("../Models/clubMerge");
const ctl = require("../Controllers/UserContollers/clubMergeController");

const res = () => {
  const r = { code: 200 };
  r.status = (c) => ((r.code = c), r);
  r.json = (b) => ((r.body = b), r);
  return r;
};

test("merged club meets in the host club; others unchanged", async () => {
  const orig = ClubMerge.findOne;
  ClubMerge.findOne = (q) => ({
    lean: async () => (q.guestStage === "stage1" ? { _id: "m1", hostStage: "stage2", guestStage: "stage1" } : null),
  });
  try {
    assert.deepEqual(await ctl.effectiveClubStage("English", "stage1"), { stage: "stage2", mergedInto: "stage2", mergeId: "m1" });
    assert.deepEqual(await ctl.effectiveClubStage("English", "stage3"), { stage: "stage3", mergedInto: null });
  } finally {
    ClubMerge.findOne = orig;
  }
});

test("create: no self-merge, no club in two merges", async () => {
  const orig = { find: ClubMerge.find, insertMany: ClubMerge.insertMany };
  let active = [];
  ClubMerge.find = () => ({ lean: async () => active });
  ClubMerge.insertMany = async (rows) => rows.map((r) => ({ ...r, toObject: () => r }));
  try {
    let r = res();
    await ctl.create({ body: { language: "English", hostStage: "stage2", guestStages: ["stage2"] }, user: { name: "Jansi" } }, r, (e) => { throw e; });
    assert.equal(r.code, 400);
    active = [{ language: "English", hostStage: "stage4", guestStage: "stage3" }];
    r = res();
    await ctl.create({ body: { language: "English", hostStage: "stage2", guestStages: ["stage3"] }, user: { name: "Jansi" } }, r, (e) => { throw e; });
    assert.equal(r.code, 409); // Stage 3 club already merged
    r = res();
    await ctl.create({ body: { language: "English", hostStage: "stage2", guestStages: ["stage1", "stage5"] }, user: { name: "Jansi" } }, r, (e) => { throw e; });
    assert.equal(r.code, 201);
    assert.equal(r.body.merges.length, 2);
    assert.equal(r.body.merges[0].hostLabel, "English Stage 2 Club");
  } finally {
    Object.assign(ClubMerge, orig);
  }
});
