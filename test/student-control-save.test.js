// Run: npm test — "Student control → Save changes" (updateUserAccess) and the manual
// paid / unpaid switch (updateStudentStatus) must save without crashing.
process.env.JWT_SECRET = process.env.JWT_SECRET || "test_secret_that_is_definitely_longer_than_32_chars";
const test = require("node:test");
const assert = require("node:assert/strict");

const notify = require("../utils/notify");
for (const k of Object.keys(notify)) if (typeof notify[k] === "function") notify[k] = () => {};
const trainerAlerts = require("../utils/trainerAlerts");
for (const k of Object.keys(trainerAlerts)) if (typeof trainerAlerts[k] === "function" && k !== "classesOf") trainerAlerts[k] = () => {};
const feeMonth = require("../utils/feeMonth");
const saved = [];
feeMonth.saveMonth = async (u) => saved.push(u.feeStatus);

const User = require("../Models/users");
const auth = require("../Controllers/UserContollers/authController");
const ID = "6ad1c36988b736c836a264ad";

const student = () => {
  const u = new User({ _id: ID, role: "student", name: "Sanjay", phone: "9392059525", mode: "online", feeStatus: "unpaid" });
  u.save = async function () { return this; };
  return u;
};
const res = () => {
  const r = { code: 200, body: null };
  r.status = (c) => ((r.code = c), r);
  r.json = (b) => ((r.body = b), r);
  return r;
};
User.find = () => ({ select: () => ({ lean: async () => [] }), lean: async () => [] });
User.findOne = () => ({ select: () => ({ lean: async () => null }), lean: async () => null });

test("Student control → Save changes works (no 'beforeFee is not defined')", async () => {
  const u = student();
  User.findById = async () => u;
  const r = res();
  await auth.updateUserAccess({ body: { userId: ID, englishAccess: { stage4: true }, mode: "online" }, user: { _id: "admin" } }, r);
  assert.notEqual(r.code, 500, JSON.stringify(r.body));
  assert.equal(r.code, 200);
});

test("marking paid by hand saves the fee month", async () => {
  const u = student();
  User.findById = async () => u;
  saved.length = 0;
  const r = res();
  await auth.updateStudentStatus({ body: { userId: ID, feeStatus: "paid" }, user: { _id: "admin" } }, r);
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.deepEqual(saved, ["paid"]);
});
