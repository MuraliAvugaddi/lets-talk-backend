// 🔁 Trainer with two shifts: morning in one mode, afternoon in the other (same stage)
process.env.JWT_SECRET = "test_secret_that_is_definitely_longer_than_32_chars";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/never-used";
const test = require("node:test");
const assert = require("node:assert/strict");
const User = require("../Models/users");
const shift = require("../utils/trainerShift");

const raju = (morning = "online", extra = {}) => ({
  _id: "u1", name: "Raju", role: "teacher", mode: "online", teacherSection: "C",
  twoShift: { on: true, morning, section: "C" }, ...extra,
});
const at = (h, m = 0) => h * 60 + m;

test("morning online (E3) → afternoon offline", () => {
  assert.deepEqual(shift.wanted(raju(), at(5, 0)), { shift: "morning", mode: "online", section: "C" });
  assert.deepEqual(shift.wanted(raju(), at(11, 59)), { shift: "morning", mode: "online", section: "C" });
  assert.deepEqual(shift.wanted(raju(), at(12, 0)), { shift: "afternoon", mode: "offline", section: "None" });
  assert.deepEqual(shift.wanted(raju(), at(20, 0)), { shift: "afternoon", mode: "offline", section: "None" });
  assert.deepEqual(shift.wanted(raju(), at(0, 0)), { shift: "morning", mode: "online", section: "C" }); // next day
});

test("manager can pick the other way: morning offline → afternoon online", () => {
  assert.equal(shift.wanted(raju("offline"), at(6)).mode, "offline");
  assert.deepEqual(shift.wanted(raju("offline"), at(16)), { shift: "afternoon", mode: "online", section: "C" });
});

test("normal trainer (two shifts off) is never touched", () => {
  assert.equal(shift.wanted({ twoShift: { on: false } }, at(13)), null);
  assert.equal(shift.wanted({}, at(13)), null);
});

test("applyAll switches only trainers in the wrong mode and tells the app", async () => {
  const origFind = User.find, origUpdate = User.updateOne;
  const updates = [];
  const people = [
    raju(), // online C at 1 PM → must go offline
    { ...raju(), _id: "u2", name: "Sita", mode: "offline", teacherSection: "None" }, // already right
  ];
  User.find = () => ({ select: () => ({ lean: async () => people }) });
  User.updateOne = async (q, u) => updates.push([q, u]);
  const sent = [];
  const io = { to: (room) => ({ emit: (ev, d) => sent.push([room, ev, d]) }) };
  try {
    // 13:00 IST = 07:30 UTC
    const n = await shift.applyAll(io, new Date("2027-01-01T07:30:00Z"));
    assert.equal(n, 1);
    assert.deepEqual(updates, [[{ _id: "u1" }, { $set: { mode: "offline", teacherSection: "None" } }]]);
    assert.deepEqual(sent[0], ["u1", "shift_changed", { mode: "offline", section: "None", shift: "afternoon" }]);
  } finally {
    User.find = origFind;
    User.updateOne = origUpdate;
  }
});
