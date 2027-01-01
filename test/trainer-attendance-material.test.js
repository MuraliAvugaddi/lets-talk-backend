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

test("staff attendance: two shifts — morning by 5:30 AM, afternoon by 3:30 PM, after = Late", () => {
  const s = { morningStart: "05:30", afternoonStart: "15:30", graceMinutes: 0, splitAt: "12:00" };
  const at = (h, m) => new Date(Date.UTC(2026, 11, 1, h, m) - 330 * 60000); // IST h:m
  // 🌅 morning
  assert.deepStrictEqual(staff.statusAt(at(5, 10), s), { shift: "morning", status: "Present", lateByMinutes: 0, startTime: "05:30" });
  assert.deepStrictEqual(staff.statusAt(at(5, 30), s), { shift: "morning", status: "Present", lateByMinutes: 0, startTime: "05:30" });
  assert.deepStrictEqual(staff.statusAt(at(5, 45), s), { shift: "morning", status: "Late", lateByMinutes: 15, startTime: "05:30" });
  assert.deepStrictEqual(staff.statusAt(at(11, 59), s), { shift: "morning", status: "Late", lateByMinutes: 389, startTime: "05:30" });
  // 🌇 afternoon (after 12:00 noon)
  assert.deepStrictEqual(staff.statusAt(at(12, 0), s), { shift: "afternoon", status: "Present", lateByMinutes: 0, startTime: "15:30" });
  assert.deepStrictEqual(staff.statusAt(at(15, 20), s), { shift: "afternoon", status: "Present", lateByMinutes: 0, startTime: "15:30" });
  assert.deepStrictEqual(staff.statusAt(at(15, 49), s), { shift: "afternoon", status: "Late", lateByMinutes: 19, startTime: "15:30" });
  // grace minutes still work if the owner sets them
  assert.strictEqual(staff.statusAt(at(5, 35), { ...s, graceMinutes: 10 }).status, "Present");
  assert.strictEqual(staff.cleanTime("9:30 am"), "09:30");
  assert.strictEqual(staff.cleanTime("2:05 PM"), "14:05");
  assert.strictEqual(staff.cleanTime("25:00"), "");
  const ps = staff.publicSettings(s, at(6, 0));
  assert.strictEqual(ps.morningUntil, "5:30 AM");
  assert.strictEqual(ps.afternoonUntil, "3:30 PM");
  assert.strictEqual(ps.shift, "morning");
  assert.strictEqual(staff.publicSettings(s, at(14, 0)).shift, "afternoon");
  // a day: both on time = Present, one late = Late, one missing = Partial
  assert.strictEqual(staff.dayStatus({ morning: { status: "Present" }, afternoon: { status: "Present" } }), "Present");
  assert.strictEqual(staff.dayStatus({ morning: { status: "Present" }, afternoon: { status: "Late" } }), "Late");
  assert.strictEqual(staff.dayStatus({ morning: { status: "Present" } }), "Partial");
  // today in the morning: nothing counted absent yet; in the afternoon: the morning counts
  assert.deepStrictEqual(staff.shiftsToCount("01-12-2026", "01-12-2026", "morning"), []);
  assert.deepStrictEqual(staff.shiftsToCount("01-12-2026", "01-12-2026", "afternoon"), ["morning"]);
  assert.deepStrictEqual(staff.shiftsToCount("30-11-2026", "01-12-2026", "afternoon"), ["morning", "afternoon"]);
});
