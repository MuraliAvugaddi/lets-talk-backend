const test = require("node:test");
const assert = require("node:assert");

const { _internal: mat } = require("../Controllers/UserContollers/materialAccessController");
const { _internal: ta } = require("../Controllers/UserContollers/trainerAttendanceController");
const { dateKey } = require("../utils/time");

test("material: Stage 3 student gets Stage 1 + 2 material, current stage untouched", () => {
  const p = mat.plan({ englishAccess: { stage3: true }, englishDone: {} });
  assert.deepStrictEqual(p.opened, ["English Stage 1", "English Stage 2"]);
  assert.strictEqual(p.set.englishDone.stage1, true);
  assert.strictEqual(p.set.englishDone.stage2, true);
  assert.strictEqual(p.set.englishDone.stage3, false); // still the live stage
  assert.strictEqual(p.set.hindiDone, undefined); // no Hindi → nothing written
});

test("material: already open / Stage 1 student → nothing to do", () => {
  assert.strictEqual(mat.plan({ englishAccess: { stage1: true } }), null);
  assert.strictEqual(mat.plan({ englishAccess: { stage3: true }, englishDone: { stage1: true, stage2: true } }), null);
});

test("material: Hindi + English both handled", () => {
  const p = mat.plan({ englishAccess: { stage2: true }, hindiAccess: { stage5: true }, hindiDone: { stage1: true } });
  assert.deepStrictEqual(p.opened, ["English Stage 1", "Hindi Stage 2", "Hindi Stage 3", "Hindi Stage 4"]);
});

test("trainer attendance: % per student and class, absent days, today", () => {
  const today = dateKey();
  const y = dateKey(new Date(Date.now() - 86400000));
  const days = [y, today];
  const c = {
    cls: { language: "English", stage: "stage1", stages: ["stage1"], f: { access: "englishAccess" } },
    students: [
      { _id: "a1", name: "Asha", englishAccess: { stage1: true } },
      { _id: "b2", name: "Babu", englishAccess: { stage1: true } },
    ],
  };
  const records = [
    { userId: "a1", language: "English", stage: "stage1", date: y, status: "Present" },
    { userId: "a1", language: "English", stage: "stage1", date: today, status: "Late" },
    { userId: "b2", language: "English", stage: "stage1", date: y, status: "Absent" },
    { userId: "b2", language: "Hindi", stage: "stage1", date: today, status: "Present" }, // other language → ignored
  ];
  const { rows, summary } = ta.summarise(c, records, days, 60);
  const asha = rows.find((r) => r.name === "Asha");
  const babu = rows.find((r) => r.name === "Babu");
  assert.strictEqual(summary.classDays, 2);
  assert.strictEqual(asha.percent, 100);
  assert.strictEqual(babu.percent, 0);
  assert.strictEqual(babu.absent, 2);
  assert.strictEqual(summary.percent, 50);
  assert.strictEqual(summary.low, 1);
  assert.strictEqual(summary.todayPresent, 1);
  assert.strictEqual(summary.todayAbsent, 1);
});

test("trainer attendance: ranges", () => {
  assert.strictEqual(ta.rangeDays("today").days.length, 1);
  assert.strictEqual(ta.rangeDays("7d").days.length, 7);
  assert.ok(ta.rangeDays("month").days.length >= 1);
  assert.strictEqual(ta.threshold("abc"), 60);
  assert.strictEqual(ta.threshold(75), 75);
});

const { _internal: staff } = require("../Controllers/UserContollers/staffAttendanceController");

test("staff attendance: on time = Present, after grace = Late", () => {
  const s = { startTime: "09:30", graceMinutes: 10 };
  const at = (hh, mm) => new Date(`2026-12-27T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00+05:30`);
  assert.deepStrictEqual(staff.statusAt(at(9, 20), s), { status: "Present", lateByMinutes: 0 });
  assert.deepStrictEqual(staff.statusAt(at(9, 40), s), { status: "Present", lateByMinutes: 0 });
  assert.deepStrictEqual(staff.statusAt(at(9, 55), s), { status: "Late", lateByMinutes: 25 });
  assert.strictEqual(staff.cleanTime("9:30 am"), "09:30");
  assert.strictEqual(staff.cleanTime("2:05 PM"), "14:05");
  assert.strictEqual(staff.cleanTime("25:00"), "");
  assert.strictEqual(staff.publicSettings(s).onTimeUntil, "9:40 AM");
});
