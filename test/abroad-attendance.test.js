// 🌍 students outside India (USA, Japan …) are never "Late" — they join whatever class fits their time zone
process.env.JWT_SECRET = process.env.JWT_SECRET || "test_secret_that_is_definitely_longer_than_32_chars";
const test = require("node:test");
const assert = require("node:assert/strict");
const att = require("../Controllers/UserContollers/attendanceController");

// 06:20 AM IST (50 min after the 05:30 class started)
const lateMorning = new Date("2026-12-12T00:50:00Z");

test("India student 50 min late → Late", () => {
  const a = att._arrivalInfo({ role: "student", countryCode: "91" }, lateMorning, "05:30 AM - 07:00 AM");
  assert.equal(a.status, "Late");
});

test("USA / Japan student at the same minute → Present (no late)", () => {
  for (const cc of ["1", "81", "971", "+1"]) {
    const a = att._arrivalInfo({ role: "student", countryCode: cc }, lateMorning, "05:30 AM - 07:00 AM");
    assert.equal(a.status, "Present", cc);
    assert.equal(a.lateByMinutes, 0);
  }
});

test("who counts as outside India", () => {
  assert.equal(att._isAbroad({ role: "student", countryCode: "1" }), true);
  assert.equal(att._isAbroad({ role: "student", countryCode: "91" }), false);
  assert.equal(att._isAbroad({ role: "student" }), false); // old accounts = India
  assert.equal(att._isAbroad({ role: "teacher", countryCode: "1" }), false); // trainers keep their rules
});
