// Run: npm test — 📅 new month: January list starts empty, December stays viewable;
// a missed 00:00 reset (server restarting) is caught up on the 1st–3rd, never twice
process.env.JWT_SECRET = process.env.JWT_SECRET || "test_secret_that_is_definitely_longer_than_32_chars";
const test = require("node:test");
const assert = require("node:assert/strict");

const FeeHistory = require("../Models/feeHistory");
const FeeMonth = require("../Models/feeMonth");
const User = require("../Models/users");
const feeMonth = require("../utils/feeMonth");
const auth = require("../Controllers/UserContollers/authController");
const fee = require("../Controllers/UserContollers/feeController");

const res = () => {
  const r = { code: 200, body: null };
  r.status = (c) => ((r.code = c), r);
  r.json = (b) => ((r.body = b), r);
  return r;
};

test("catch-up: Jan 2 and December not archived → reset runs once", async () => {
  let archived = false;
  let resets = 0;
  FeeHistory.exists = async (q) => (q.monthYear === "12-2026" && archived ? { _id: 1 } : null);
  FeeHistory.findOneAndUpdate = async () => {
    archived = true;
    return {};
  };
  User.countDocuments = async () => 0;
  User.updateMany = async () => {
    resets++;
    return { modifiedCount: 0 };
  };
  feeMonth.archiveMonth = async () => 0;
  const jan2 = new Date("2027-01-02T06:00:00+05:30");
  assert.equal(await auth.catchUpMonthlyReset(jan2), true);
  assert.equal(resets, 1);
  assert.equal(await auth.catchUpMonthlyReset(jan2), false); // already done → never twice
  assert.equal(resets, 1);
});

test("catch-up never runs after the 3rd (no mid-month reset)", async () => {
  FeeHistory.exists = async () => null;
  let resets = 0;
  User.updateMany = async () => {
    resets++;
    return {};
  };
  assert.equal(await auth.catchUpMonthlyReset(new Date("2026-12-12T12:00:00+05:30")), false);
  assert.equal(resets, 0);
});

test("History → December: screenshots, amounts and counts of that month (read-only)", async () => {
  FeeMonth.find = () => ({
    lean: async () => [
      { student: "a", name: "Ayush", status: "paid", amountDue: 2700, amountPaid: 2700, englishStages: [3], hindiStages: [], stream: "A",
        payments: [{ amount: 2000, screenshot: "https://x/1.jpg", at: new Date("2026-12-05") }, { amount: 700, screenshot: "https://x/2.jpg", at: new Date("2026-12-11") }] },
      { student: "b", name: "Purna", status: "partial", amountDue: 2700, amountPaid: 2000, englishStages: [3], hindiStages: [], payments: [{ amount: 2000, screenshot: "https://x/3.jpg" }] },
      { student: "c", name: "Sanjay", status: "not_paid", englishStages: [3], hindiStages: [] },
      { student: "d", name: "Old", status: "paused", englishStages: [1], hindiStages: [] },
    ],
  });
  FeeMonth.distinct = async () => ["12-2026"];
  feeMonth._ready = () => true;
  const r = res();
  await fee.getFeeHistoryMonth({ query: { month: "12-2026" } }, r);
  assert.equal(r.code, 200);
  assert.equal(r.body.label, "Dec 2026");
  assert.deepEqual(
    { t: r.body.summary.total, p: r.body.summary.paid, h: r.body.summary.partial, n: r.body.summary.notPaid, a: r.body.summary.amount },
    { t: 3, p: 1, h: 1, n: 1, a: 4700 }
  );
  const ayush = r.body.students.find((s) => s.name === "Ayush");
  assert.equal(ayush.feePaymentStatus, "verified");
  assert.equal(ayush.feePayments.length, 2);
  assert.equal(ayush.pastMonth, true);
  assert.equal(r.body.students.find((s) => s.name === "Purna").feePaymentStatus, "partial");

  const bad = res();
  await fee.getFeeHistoryMonth({ query: { month: "2026-12" } }, bad);
  assert.equal(bad.code, 400);
});
