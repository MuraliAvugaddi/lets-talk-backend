const test = require("node:test");
const assert = require("node:assert");

const StageMerge = require("../Models/stageMerge");
const eng = require("../Controllers/UserContollers/englishStageMergeController");

const rows = [
  { _id: "m1", language: "English", mode: "online", hostStage: "stage1", guestStage: "stage2", isActive: true },
  { _id: "m2", language: "English", mode: "online", hostStage: "stage1", guestStage: "stage3", isActive: true },
  { _id: "m3", language: "English", mode: "offline", hostStage: "stage4", guestStage: "stage5", isActive: true },
];

test("English stage merge: online Stage 2 → Stage 1, offline untouched", async () => {
  const orig = StageMerge.find;
  StageMerge.find = () => ({ lean: async () => rows });
  try {
    eng._internal.forget();
    const e2 = await eng.effectiveEnglishStage("stage2", "online");
    assert.equal(e2.stage, "stage1");
    assert.equal(e2.mergedInto, "stage1");
    assert.equal(e2.mergeId, "m1");
    assert.equal(e2.hostSection, ""); // same mode → their own stream
    assert.strictEqual((await eng.effectiveEnglishStage("stage2", "offline")).mergedInto, null); // online merge only
    assert.strictEqual((await eng.effectiveEnglishStage("stage5", "offline")).stage, "stage4");
    assert.strictEqual((await eng.effectiveEnglishStage("stage5", "online")).mergedInto, null);
    assert.deepStrictEqual(await eng.englishGuestStagesOf("stage1", "online"), ["stage2", "stage3"]);
    assert.deepStrictEqual(await eng.englishGuestStagesOf("stage1", "offline"), []);
    assert.deepStrictEqual(await eng.englishGuestStagesOf("stage4", "offline"), ["stage5"]);
  } finally {
    StageMerge.find = orig;
    eng._internal.forget();
  }
});

test("English stage merge: model accepts English + mode", () => {
  const doc = new StageMerge({ language: "English", mode: "offline", hostStage: "stage1", guestStage: "stage2" });
  assert.strictEqual(doc.validateSync(), undefined);
  const hindi = new StageMerge({ hostStage: "stage1", guestStage: "stage2" });
  assert.strictEqual(hindi.language, "Hindi");
  assert.strictEqual(hindi.mode, "");
});

test("converted student stays with the HOME trainer (homeModeQuery)", () => {
  const { homeModeQuery } = require("../utils/normalize");
  const sift = (q, u) =>
    q.$or.some((c) =>
      Object.entries(c).every(([k, v]) =>
        v && typeof v === "object" && v.$nin ? !v.$nin.includes(u[k]) : u[k] === v
      )
    );
  const murali = { mode: "online", modeBase: "offline" }; // offline student, online for 2 days
  const normalOnline = { mode: "online" };
  const normalOffline = { mode: "offline", modeBase: "" };
  assert.equal(sift(homeModeQuery("offline"), murali), true); // offline trainer sees him
  assert.equal(sift(homeModeQuery("online"), murali), false); // online trainer does not
  assert.equal(sift(homeModeQuery("online"), normalOnline), true);
  assert.equal(sift(homeModeQuery("offline"), normalOffline), true);
  assert.equal(sift(homeModeQuery("online"), normalOffline), false);
});

test("offline Stage 1 → ONLINE Stage 1 • E1: online room takes them, offline room does not", async () => {
  const orig = StageMerge.find;
  StageMerge.find = () => ({
    lean: async () => [
      { _id: "x1", language: "English", mode: "offline", hostMode: "online", hostSection: "A", hostStage: "stage1", guestStage: "stage1", isActive: true },
    ],
  });
  try {
    eng._internal.forget();
    const eff = await eng.effectiveEnglishStage("stage1", "offline");
    assert.equal(eff.stage, "stage1");
    assert.equal(eff.hostMode, "online");
    assert.equal(eff.hostSection, "A");
    assert.match(eff.label, /E1 \(online\)/);
    assert.deepStrictEqual(await eng.englishGuestStagesOf("stage1", "online"), ["stage1"]);
    assert.deepStrictEqual(await eng.englishGuestStagesOf("stage1", "offline"), []);
    assert.equal((await eng.effectiveEnglishStage("stage1", "online")).mergedInto, null); // online students untouched
  } finally {
    StageMerge.find = orig;
    eng._internal.forget();
  }
});
