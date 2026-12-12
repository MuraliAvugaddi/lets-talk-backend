// Run: npm test — trainer gets a notification when the admin assigns / changes their class
process.env.JWT_SECRET = process.env.JWT_SECRET || "test_secret_that_is_definitely_longer_than_32_chars";
const test = require("node:test");
const assert = require("node:assert/strict");

const push = require("../utils/push");
const pushed = [];
push.later = (fn) => fn();
push.toUsers = async (ids, msg) => pushed.push([String(ids), msg]);

const { trainerAssigned, streamLabel, classLabel } = require("../utils/trainerAlerts");

test("stream names: A → Stream E1 … E → Stream E5", () => {
  assert.equal(streamLabel("A"), "Stream E1");
  assert.equal(streamLabel("e"), "Stream E5");
  assert.equal(streamLabel("None"), "");
  assert.equal(classLabel({ language: "English", stage: "stage6", section: "B", batch: "", mode: "online" }), "English Stage 6 • Stream E2");
});

test("class changed → push + live pop-up; nothing changed → nothing", () => {
  const emitted = [];
  const req = { user: { name: "Priya", role: "admin" }, io: { to: (id) => ({ emit: (e, d) => emitted.push([id, e, d]) }) } };
  const t = { _id: "t1", role: "teacher", language: "English", teacherStage: "stage6", teacherSection: "B", mode: "online" };
  trainerAssigned(req, t, { language: "English", stage: "stage5", section: "B", mode: "online" });
  assert.equal(pushed.length, 1);
  assert.match(pushed[0][1].body, /English Stage 6 • Stream E2 • Online/);
  assert.equal(emitted[0][1], "class_assigned");

  trainerAssigned(req, t, { language: "English", stage: "stage6", section: "B", mode: "online" });
  assert.equal(pushed.length, 1);
});
