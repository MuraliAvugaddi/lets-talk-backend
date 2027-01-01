// 👤 One-by-one (1:1) classes
process.env.JWT_SECRET = "test_secret_that_is_definitely_longer_than_32_chars";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/never-used";
const test = require("node:test");
const assert = require("node:assert/strict");
const one = require("../utils/oneToOne");
const User = require("../Models/users");
const ctl = require("../Controllers/UserContollers/oneToOneController");

const sid = "507f1f77bcf86cd799439011";
const ramesh = { _id: sid, name: "Ramesh", oneToOne: { on: true, language: "English", trainerId: "t1", start: "05:30", end: "07:00" } };
const lokesh = { _id: "507f1f77bcf86cd799439022", name: "Lokesh", oneToOne: { on: true, language: "English", trainerId: "t1", start: "10:00", end: "12:00" } };
const at = (h, m = 0) => h * 60 + m;

test("1:1 trainer / student detection", () => {
  assert.equal(one.isOneTrainer({ role: "teacher", teacherSection: "OneToOne" }), true);
  assert.equal(one.isOneTrainer({ role: "teacher", teacherSection: "A" }), false);
  assert.equal(one.isOneStudent(ramesh, "English"), true);
  assert.equal(one.isOneStudent(ramesh, "Hindi"), false); // regular class in Hindi
});

test("room: only that student + today", () => {
  const room = one.roomFor("English", sid);
  assert.match(room, /^one_english_507f1f77bcf86cd799439011_class_\d{8}_/);
  assert.deepEqual(one.parseRoom(room), { language: "English", studentId: sid });
  assert.equal(one.parseRoom("english_stage1_seca_class_20270101_v3"), null);
});

test("slot label reads like a batch timing (attendance uses the start)", () => {
  assert.equal(one.slotLabel(lokesh.oneToOne), "10:00 AM - 12:00 PM");
  assert.equal(one.slotLabel(ramesh.oneToOne), "05:30 AM - 07:00 AM");
});

test("Raju taps Start: the student whose time it is", () => {
  assert.equal(one.pickNow([lokesh, ramesh], at(5, 15)).now.name, "Ramesh"); // 15 min early is fine
  assert.equal(one.pickNow([lokesh, ramesh], at(8, 0)).now, null);
  assert.equal(one.pickNow([lokesh, ramesh], at(8, 0)).next.name, "Lokesh");
  assert.equal(one.pickNow([lokesh, ramesh], at(11, 0)).now.name, "Lokesh");
});

test("no two students at the same time for one trainer", () => {
  assert.equal(one.overlaps({ start: "06:30", end: "08:00" }, ramesh.oneToOne), true);
  assert.equal(one.overlaps({ start: "07:00", end: "08:00" }, ramesh.oneToOne), false);
});

test("student's stage = highest stage he has", () => {
  assert.equal(one.studentStage({ englishAccess: { stage1: true, stage2: true } }, "English"), "stage2");
  assert.equal(one.studentStage({ englishAccess: {} }, "English"), "");
});

test("assign refuses an offline student and a clash", async () => {
  const origFind = User.findById, origList = User.find;
  const saved = [];
  const student = (mode) => ({
    _id: sid, name: "Ramesh", role: "student", mode, englishAccess: { stage2: true },
    save: async function () { saved.push(this.oneToOne); }, toObject() { return this; },
  });
  const trainer = { _id: "t1", name: "Raju", role: "teacher", teacherSection: "OneToOne", language: "English" };
  const res = () => { const r = { code: 200 }; r.status = (c) => ((r.code = c), r); r.json = (b) => ((r.body = b), r); return r; };
  let who = "offline";
  User.findById = (id) => ({
    select: () => (String(id) === "t1" ? { lean: async () => trainer } : Promise.resolve(student(who))),
  });
  User.find = () => ({ select: () => ({ lean: async () => [lokesh] }) });
  try {
    const body = { trainerId: "507f1f77bcf86cd799439099", start: "10:30", end: "11:30" };
    User.findById = (id) => ({
      select: () => (String(id) === body.trainerId ? { lean: async () => trainer } : Promise.resolve(student(who))),
    });
    let r = res();
    await ctl.assign({ params: { id: sid }, body }, r, (e) => { throw e; });
    assert.equal(r.code, 400); // offline
    who = "online";
    r = res();
    await ctl.assign({ params: { id: sid }, body }, r, (e) => { throw e; });
    assert.equal(r.code, 409); // Lokesh 10–12 clashes
    r = res();
    await ctl.assign({ params: { id: sid }, body: { ...body, start: "05:30", end: "07:00" } }, r, (e) => { throw e; });
    assert.equal(r.code, 200);
    assert.equal(saved[0].trainerName, "Raju");
    assert.equal(saved[0].start, "05:30");
  } finally {
    User.findById = origFind;
    User.find = origList;
  }
});
