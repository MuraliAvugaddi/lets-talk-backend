// 🧭 Two screens share GET /admin/trainer-attendance:
//   • Trainer check-in   → ?date=YYYY-MM-DD  (phone, morning / afternoon, status)
//   • Students by trainer → ?range=7d
// The students-by-trainer handler must pass ?date requests on to the check-in handler.
process.env.JWT_SECRET = "test_secret_that_is_definitely_longer_than_32_chars";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/never-used";
const test = require("node:test");
const assert = require("node:assert/strict");
const { overview } = require("../Controllers/UserContollers/trainerAttendanceController");

test("check-in request (?date=…) is handed to the check-in route", async () => {
  let passed = false;
  let answered = false;
  const res = { status() { answered = true; return this; }, json() { answered = true; return this; }, set() { return this; } };
  await overview({ query: { date: "2026-12-30", stage: "all", language: "all", mode: "all" } }, res, () => (passed = true));
  assert.equal(passed, true);
  assert.equal(answered, false);
});

test("students-by-trainer request (?range=7d) is NOT handed on", async () => {
  let passed = false;
  const res = { status() { return this; }, json() { return this; }, set() { return this; } };
  await overview({ query: { range: "7d" } }, res, () => (passed = true)).catch(() => {});
  assert.equal(passed, false);
});