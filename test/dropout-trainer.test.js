// 👨‍🏫 Dropouts by trainer: which trainer's class each dropout came from
process.env.JWT_SECRET = "test_secret_that_is_definitely_longer_than_32_chars";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/never-used";
const test = require("node:test");
const assert = require("node:assert/strict");
const User = require("../Models/users");
const ct = require("../utils/classTrainer");

const trainers = [
  { _id: "t1", name: "Ravi", language: "English", teacherStage: "stage2", teacherSection: "A", mode: "online" },
  { _id: "t2", name: "Pavani", language: "English", teacherStage: "stage2", teacherSection: "None", mode: "offline" },
  { _id: "t3", name: "Sita", language: "Hindi", teacherStage: "stage1", teacherSection: "None", mode: "online" },
  { _id: "t4", name: "Club", language: "English", teacherStage: "stage2", teacherSection: "Club", mode: "online" },
  { _id: "t5", name: "Raju", language: "English", teacherStage: "stage5", teacherSection: "C", mode: "offline", twoShift: { on: true, section: "C" } },
];

test("class → trainer (stream, offline, Hindi, two shifts; clubs skipped)", async () => {
  const orig = User.find;
  User.find = () => ({ select: () => ({ lean: async () => trainers }) });
  try {
    const m = await ct.trainerMap();
    assert.equal(m.get(ct.keyOf("English", "stage2", "online", "A"))[0].name, "Ravi");
    assert.equal(m.get(ct.keyOf("English", "stage2", "offline", "B"))[0].name, "Pavani"); // offline has no stream
    assert.equal(m.get(ct.keyOf("Hindi", "stage1", "online", "X"))[0].name, "Sita");
    assert.equal(m.get(ct.keyOf("English", "stage5", "online", "C"))[0].name, "Raju"); // two shifts: online E3…
    assert.equal(m.get(ct.keyOf("English", "stage5", "offline", ""))[0].name, "Raju"); // …and offline
    assert.equal((m.get(ct.keyOf("English", "stage2", "online", "")) || []).length, 0); // club not a class trainer
    const s = await ct.trainerOfStudent({ mode: "online", onlineSection: "A" }, "English", "stage2", m);
    assert.equal(s.name, "Ravi");
    const one = await ct.trainerOfStudent({ oneToOne: { on: true, language: "English", trainerId: "t9", trainerName: "Lokesh" } }, "English", "stage2", m);
    assert.equal(one.name, "Lokesh"); // 1:1 student → his 1:1 trainer
  } finally {
    User.find = orig;
  }
});
