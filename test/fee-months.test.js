// Run: npm test — 📅 fee month by month (history survives the monthly reset)
process.env.JWT_SECRET = process.env.JWT_SECRET || "test_secret_that_is_definitely_longer_than_32_chars";
const test = require("node:test");
const assert = require("node:assert/strict");

const notify = require("../utils/notify");
notify.feeRejected = () => {};
notify.feeApproved = () => {};
notify.feePartial = () => {};

const User = require("../Models/users");
const FeeMonth = require("../Models/feeMonth");
const feeMonth = require("../utils/feeMonth");
const fee = require("../Controllers/UserContollers/feeController");
const { monthKey } = require("../utils/time");

const res = () => {
  const r = { code: 200, body: null };
  r.status = (c) => ((r.code = c), r);
  r.json = (b) => ((r.body = b), r);
  return r;
};
const ID = "6ad1c36988b736c836a264ad";

// Ayush: paid ₹2,000 first, then ₹700 → both screenshots must stay
const ayush = () => ({
  _id: ID,
  role: "student",
  name: "Ayush",
  phone: "6304269005",
  mode: "online",
  onlineSection: "A",
  englishAccess: { stage3: true },
  hindiAccess: {},
  feeStatus: "unpaid",
  feePaymentStatus: "pending_verification",
  feeAmountDue: 2700,
  feeAmountPaid: 2000,
  feePaymentScreenshot: "https://x/700.jpg",
  feePayments: [{ amount: 2000, screenshot: "https://x/2000.jpg", at: new Date("2026-12-05"), byName: "Manager" }],
  save: async function () { return this; },
});

test("approve the ₹700 → fee month saved with BOTH screenshots", async () => {
  const user = ayush();
  User.findById = async () => user;
  const saved = [];
  feeMonth._ready = () => true;
  FeeMonth.updateOne = async (q, u, o) => saved.push([q, u, o]);
  const r = res();
  await fee.verifyFeePayment({ body: { userId: ID, status: "verified", amount: 700, totalFee: 2700 } }, r);
  assert.equal(r.code, 200);
  assert.equal(user.feeStatus, "paid");
  assert.equal(saved.length, 1);
  const [q, u, o] = saved[0];
  assert.deepEqual(q, { student: ID, monthYear: monthKey() });
  assert.equal(o.upsert, true);
  assert.equal(u.$set.status, "paid");
  assert.equal(u.$set.amountPaid, 2700);
  assert.deepEqual(u.$set.payments.map((p) => [p.amount, p.screenshot]), [
    [2000, "https://x/2000.jpg"],
    [700, "https://x/700.jpg"],
  ]);
  assert.equal(u.$set.stream, "A");
  assert.deepEqual(u.$set.englishStages, [3]);
});

test("no database → saving the month is skipped, the payment still works", async () => {
  const user = ayush();
  User.findById = async () => user;
  feeMonth._ready = () => false;
  let called = false;
  FeeMonth.updateOne = async () => (called = true);
  const r = res();
  await fee.verifyFeePayment({ body: { userId: ID, status: "verified", amount: 700, totalFee: 2700 } }, r);
  assert.equal(r.code, 200);
  assert.equal(called, false);
});

test("database error while saving the month never breaks the payment", async () => {
  const user = ayush();
  User.findById = async () => user;
  feeMonth._ready = () => true;
  FeeMonth.updateOne = async () => {
    throw new Error("db down");
  };
  const r = res();
  await fee.verifyFeePayment({ body: { userId: ID, status: "verified", amount: 700, totalFee: 2700 } }, r);
  assert.equal(r.code, 200);
  assert.equal(r.body.feeStatus, "paid");
});

test("status of the month", () => {
  const s = feeMonth.statusOf;
  assert.equal(s({ feeStatus: "paid" }), "paid");
  assert.equal(s({ feePaymentStatus: "pending_verification" }), "pending");
  assert.equal(s({ feePaymentStatus: "partial", feeAmountPaid: 1000 }), "partial");
  assert.equal(s({ feePaymentStatus: "rejected" }), "rejected");
  assert.equal(s({ feePaymentStatus: "not_submitted" }), "not_paid");
  assert.equal(s({ isDropout: true, feeStatus: "paid" }), "paused");
});

test("month list: join month → now, newest first; saved / old / no record", () => {
  const now = new Date("2026-12-11T10:00:00+05:30");
  const u = {
    ...ayush(),
    createdAt: new Date("2026-08-20T10:00:00+05:30"),
    lastFeePaymentDate: new Date("2026-09-04T10:00:00+05:30"),
  };
  const records = [
    { monthYear: "11-2026", status: "paid", amountDue: 2700, amountPaid: 2700, payments: [{ amount: 2700, screenshot: "https://x/nov.jpg" }] },
    { monthYear: "10-2026", status: "not_paid", amountDue: 0, amountPaid: 0, payments: [] },
  ];
  const m = feeMonth.monthList(u, records, now);
  assert.deepEqual(m.map((x) => x.monthYear), ["12-2026", "11-2026", "10-2026", "09-2026", "08-2026"]);
  assert.deepEqual(m.map((x) => x.label), ["Dec 2026", "Nov 2026", "Oct 2026", "Sep 2026", "Aug 2026"]);
  assert.equal(m[0].current, true);
  assert.equal(m[0].status, "pending"); // live: ₹700 screenshot waiting
  assert.equal(m[0].payments.length, 1);
  assert.equal(m[1].status, "paid");
  assert.equal(m[1].payments[0].screenshot, "https://x/nov.jpg");
  assert.equal(m[2].status, "not_paid");
  assert.equal(m[3].status, "paid_old"); // last approved payment was in Sep
  assert.equal(m[4].status, "no_record");
  assert.equal(m[0].student, undefined);

  const sum = feeMonth.summaryOf(m);
  assert.equal(sum.total, 5);
  assert.equal(sum.paid, 2);
  assert.equal(sum.pending, 1);
  assert.equal(sum.notPaid, 1);
  assert.equal(sum.noRecord, 1);
});

test("month list: joined this month → only this month; never more than 36 months", () => {
  const now = new Date("2026-12-11T10:00:00+05:30");
  assert.equal(feeMonth.monthList({ ...ayush(), createdAt: now }, [], now).length, 1);
  assert.equal(feeMonth.monthList({ ...ayush(), createdAt: new Date("2019-01-01") }, [], now).length, 36);
});

test("month list: year change (Jan ← Dec)", () => {
  const now = new Date("2027-01-03T10:00:00+05:30");
  const m = feeMonth.monthList({ ...ayush(), createdAt: new Date("2026-11-10T10:00:00+05:30") }, [], now);
  assert.deepEqual(m.map((x) => x.monthYear), ["01-2027", "12-2026", "11-2026"]);
});

test("month keys", () => {
  assert.equal(feeMonth.isMonthKey("11-2026"), true);
  assert.equal(feeMonth.isMonthKey("13-2026"), false);
  assert.equal(feeMonth.isMonthKey("2026-11"), false);
  assert.equal(feeMonth.labelOf("01-2027"), "Jan 2027");
});

test("report rows of a past month: same shape as the live overview, dropouts left out", () => {
  const rows = feeMonth.reportRows([
    { student: "a", name: "A", phone: "1", mode: "online", englishStages: [3], hindiStages: [], stream: "A", status: "paid", amountPaid: 2700, amountDue: 2700 },
    { student: "b", name: "B", phone: "2", mode: "offline", englishStages: [1], hindiStages: [], stream: "", status: "not_paid" },
    { student: "c", name: "C", phone: "3", mode: "online", englishStages: [2], hindiStages: [], stream: "B", status: "paused" },
    { student: "d", name: "D", phone: "4", mode: "online", englishStages: [], hindiStages: [], stream: "", status: "not_paid" },
  ]);
  assert.deepEqual(rows.map((r) => [r._id, r.upload]), [["a", "paid"], ["b", "not_uploaded"]]);
  assert.equal(rows[0].feeAmountPaid, 2700);
  assert.equal(rows[0].stream, "A");
});

test("overview ?month=: bad month → 400; past month → saved rows + month list", async () => {
  let r = res();
  await fee.getFeeOverview({ query: { month: "2026-11" } }, r);
  assert.equal(r.code, 400);

  FeeMonth.find = () => ({ lean: async () => [{ student: "a", name: "A", mode: "online", englishStages: [5], hindiStages: [], stream: "A", status: "partial", amountPaid: 2000, amountDue: 2700 }] });
  FeeMonth.distinct = async () => ["10-2026", "11-2026"];
  feeMonth._ready = () => true;
  r = res();
  await fee.getFeeOverview({ query: { month: "11-2026" } }, r);
  assert.equal(r.code, 200);
  assert.equal(r.body.current, false);
  assert.equal(r.body.label, "Nov 2026");
  assert.equal(r.body.students[0].upload, "partial");
  assert.equal(r.body.months[0].current, true); // this month first
  assert.deepEqual(r.body.months.slice(1).map((m) => m.monthYear), ["11-2026", "10-2026"]);
});

test("student months endpoint: bad id → 400, not a student → 404, ok → months + summary", async () => {
  let r = res();
  await fee.getStudentFeeMonths({ params: { id: "nope" } }, r);
  assert.equal(r.code, 400);

  User.findById = () => ({ select: () => ({ lean: async () => ({ _id: ID, role: "teacher" }) }) });
  r = res();
  await fee.getStudentFeeMonths({ params: { id: ID } }, r);
  assert.equal(r.code, 404);

  User.findById = () => ({ select: () => ({ lean: async () => ({ ...ayush(), createdAt: new Date() }) }) });
  FeeMonth.find = () => ({ lean: async () => [] });
  FeeMonth.findOne = () => ({ sort: () => ({ select: () => ({ lean: async () => null }) }) });
  r = res();
  await fee.getStudentFeeMonths({ params: { id: ID } }, r);
  assert.equal(r.code, 200);
  assert.equal(r.body.student.name, "Ayush");
  assert.equal(r.body.months.length, 1);
  assert.equal(r.body.months[0].current, true);
  assert.equal(r.body.summary.pending, 1);
});

test("archive on the 1st: every student saved (in batches of 500) BEFORE the reset", async () => {
  const students = Array.from({ length: 1203 }, (_, i) => ({ ...ayush(), _id: `s${i}`, feeStatus: i % 2 ? "paid" : "unpaid" }));
  const order = [];
  User.find = () => ({
    select: () => ({
      lean: () => ({
        cursor: () => (async function* () { for (const s of students) yield s; })(),
      }),
    }),
  });
  const batches = [];
  FeeMonth.bulkWrite = async (ops) => { batches.push(ops.length); order.push("archive"); };
  const n = await feeMonth.archiveMonth("11-2026");
  assert.equal(n, 1203);
  assert.deepEqual(batches, [500, 500, 203]);

  // the monthly reset: archive first, then clear
  const FeeHistory = require("../Models/feeHistory");
  FeeHistory.findOneAndUpdate = async () => ({});
  User.countDocuments = async () => 0;
  User.updateMany = async () => { order.push("reset"); return { modifiedCount: 1203 }; };
  order.length = 0;
  await require("../Controllers/UserContollers/authController").resetMonthlyFeesForNewMonth();
  assert.equal(order[order.length - 1], "reset");
  assert.ok(order.indexOf("archive") < order.indexOf("reset"));
});
