// 📝 Admissions: manager's talk before the account → linked by phone; monthly report
process.env.JWT_SECRET = "test_secret_that_is_definitely_longer_than_32_chars";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/never-used";
const test = require("node:test");
const assert = require("node:assert/strict");
const Admission = require("../Models/admission");
const User = require("../Models/users");
const Attendance = require("../Models/attendance");
const ctl = require("../Controllers/UserContollers/admissionController");
const { phone10, fields } = ctl._internal;

const res = () => {
  const r = { code: 200 };
  r.status = (c) => ((r.code = c), r);
  r.json = (b) => ((r.body = b), r);
  return r;
};

test("phone: +91 98765 43210 → 9876543210 (same as the account)", () => {
  assert.equal(phone10("+91 98765-43210"), "9876543210");
  assert.equal(phone10("09876543210"), "9876543210");
});

test("fields are cleaned (rating 1–5, course, mode)", () => {
  const f = fields({ name: " Priya ", englishRating: 9, language: "French", mode: "online", education: "B.Com" });
  assert.equal(f.name, "Priya");
  assert.equal(f.englishRating, 5);
  assert.equal(f.language, "");
  assert.equal(f.mode, "online");
});

test("new account links the earlier talk by phone", async () => {
  const orig = Admission.updateMany;
  let call = null;
  Admission.updateMany = async (q, u) => ((call = [q, u]), { modifiedCount: 1 });
  try {
    await ctl.linkUser({ _id: "u1", role: "student", phone: "9876543210", createdAt: new Date("2027-01-05") });
    assert.deepEqual(call[0], { phone: "9876543210", userId: null });
    assert.equal(call[1].$set.userId, "u1");
    // trainers / managers are never linked
    call = null;
    await ctl.linkUser({ _id: "t1", role: "teacher", phone: "9876543210" });
    assert.equal(call, null);
  } finally {
    Admission.updateMany = orig;
  }
});

test("report: manager talked 3 → 2 joined (1 came to class) → 1 not joined", async () => {
  const o = { find: Admission.find, uFind: User.find, distinct: Attendance.distinct };
  const rows = [
    { managerId: "m1", managerName: "Jansi", date: "02-01-2027", userId: "s1" },
    { managerId: "m1", managerName: "Jansi", date: "02-01-2027", userId: "s2" },
    { managerId: "m1", managerName: "Jansi", date: "03-01-2027", userId: null },
    { managerId: "m2", managerName: "Ravi", date: "03-01-2027", userId: null },
  ];
  Admission.find = (q) => ({
    select: () => ({ lean: async () => (q && q.userId === null ? [] : rows) }),
  });
  User.find = () => ({ select: () => ({ lean: async () => [] }) });
  Attendance.distinct = async () => ["s1"];
  try {
    const r = res();
    await ctl.report({ query: { month: "2027-01" } }, r, (e) => { throw e; });
    assert.equal(r.code, 200);
    assert.equal(r.body.totals.talked, 4);
    assert.equal(r.body.totals.joined, 2);
    assert.equal(r.body.totals.came, 1);
    assert.equal(r.body.totals.waiting, 2);
    const jansi = r.body.managers.find((m) => m.name === "Jansi");
    assert.deepEqual([jansi.talked, jansi.joined, jansi.waiting, jansi.percent], [3, 2, 1, 67]);
    assert.equal(r.body.days[0].date, "03-01-2027"); // newest day first
  } finally {
    Admission.find = o.find;
    User.find = o.uFind;
    Attendance.distinct = o.distinct;
  }
});

test("a number that is already a student is NOT a new admission (409 + who it is)", async () => {
  const o = { findOne: User.findOne, aFindOne: Admission.findOne, create: Admission.create };
  let created = false;
  Admission.findOne = () => ({ sort: () => ({ lean: async () => null }) });
  User.findOne = () => ({
    select: () => ({
      lean: async () => ({ _id: "u1", name: "Murali", mode: "online", createdAt: new Date("2026-12-29"), englishAccess: { stage6: true } }),
    }),
  });
  Admission.create = async () => ((created = true), { toObject: () => ({}) });
  try {
    const r = { code: 200 };
    r.status = (c) => ((r.code = c), r);
    r.json = (b) => ((r.body = b), r);
    await ctl.create({ body: { name: "priya", phone: "9398315945" }, user: { _id: "m1", name: "Venkat" } }, r, (e) => { throw e; });
    assert.equal(r.code, 409);
    assert.equal(r.body.code, "student_exists");
    assert.equal(r.body.student.name, "Murali");
    assert.deepEqual(r.body.student.stages, ["English Stage 6"]);
    assert.equal(created, false);
  } finally {
    User.findOne = o.findOne;
    Admission.findOne = o.aFindOne;
    Admission.create = o.create;
  }
});

test("talk saved AFTER the account existed → alreadyStudent, not 'joined'", () => {
  const { wasStudent } = ctl._internal;
  assert.equal(wasStudent({ userId: "u", joinedAt: new Date("2026-12-29"), createdAt: new Date("2027-01-02") }), true);
  assert.equal(wasStudent({ userId: "u", joinedAt: new Date("2027-01-03"), createdAt: new Date("2027-01-02") }), false);
  assert.equal(wasStudent({ userId: null }), false);
});