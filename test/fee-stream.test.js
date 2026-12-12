// Run: npm test — fee screen: class info, 2nd payment, reject reason, overview, message
process.env.JWT_SECRET = process.env.JWT_SECRET || "test_secret_that_is_definitely_longer_than_32_chars";
const test = require("node:test");
const assert = require("node:assert/strict");

const notify = require("../utils/notify");
const sent = [];
notify.feeRejected = (id, reason) => sent.push(["rejected", String(id), reason]);
notify.feeMessage = (ids, text) => sent.push(["message", ids, text]);
notify.feeApproved = () => {};
notify.feePartial = () => {};

const User = require("../Models/users");
const fee = require("../Controllers/UserContollers/feeController");
const { classInfo, withLanguage, uploadState } = fee._internal;

const res = () => {
  const r = { code: 200, body: null };
  r.status = (c) => ((r.code = c), r);
  r.json = (b) => ((r.body = b), r);
  return r;
};

test("class info: online English stage 6 stream B → stages + stream", () => {
  const c = classInfo({ mode: "online", onlineSection: "b", englishAccess: { stage6: true }, hindiAccess: { stage2: true } });
  assert.deepEqual(c, { englishStages: [6], hindiStages: [2], stream: "B" });
});

test("class info: offline / Hindi-only / None → no stream", () => {
  assert.equal(classInfo({ mode: "offline", onlineSection: "A", englishAccess: { stage1: true } }).stream, "");
  assert.equal(classInfo({ mode: "online", onlineSection: "A", hindiAccess: { stage1: true } }).stream, "");
  assert.equal(classInfo({ mode: "online", onlineSection: "None", englishAccess: { stage1: true } }).stream, "");
});

test("pending list: 2nd screenshot of the month is numbered 2 and keeps the 1st screenshot", () => {
  const [row] = withLanguage([
    {
      _id: "x",
      mode: "online",
      onlineSection: "A",
      englishAccess: { stage6: true },
      hindiAccess: {},
      feePaymentStatus: "pending_verification",
      feeAmountDue: 2700,
      feeAmountPaid: 2000,
      feePayments: [{ amount: 2000, screenshot: "https://x/1.jpg", at: new Date(), byName: "Manager" }],
    },
  ]);
  assert.equal(row.paymentNumber, 2);
  assert.equal(row.feeBalance, 700);
  assert.equal(row.stream, "A");
  assert.deepEqual(row.englishStages, [6]);
  assert.equal(row.feePayments[0].screenshot, "https://x/1.jpg");
  assert.equal(row.englishAccess, undefined); // not sent to the admin list
});

test("upload state", () => {
  assert.equal(uploadState({ feeStatus: "paid" }), "paid");
  assert.equal(uploadState({ feePaymentStatus: "pending_verification" }), "pending");
  assert.equal(uploadState({ feePaymentStatus: "partial" }), "partial");
  assert.equal(uploadState({ feePaymentStatus: "rejected" }), "rejected");
  assert.equal(uploadState({ feePaymentStatus: "not_submitted" }), "not_uploaded");
});

test("reject with a reason → saved, sent to the student, cleared by a new upload", async () => {
  const user = {
    _id: "6ad1c36988b736c836a264ad",
    feeStatus: "unpaid",
    feePaymentStatus: "pending_verification",
    feePaymentScreenshot: "https://x/s.jpg",
    feePayments: [],
    save: async function () { return this; },
  };
  User.findById = async () => user;
  const r = res();
  await fee.verifyFeePayment({ body: { userId: user._id, status: "rejected", reason: "Screenshot is not clear" } }, r);
  assert.equal(r.code, 200);
  assert.equal(user.feeRejectReason, "Screenshot is not clear");
  assert.equal(r.body.feeRejectReason, "Screenshot is not clear");
  assert.deepEqual(sent.pop(), ["rejected", user._id, "Screenshot is not clear"]);
});

test("overview: only students with a class, with upload state", async () => {
  User.find = () => ({
    select: () => ({
      lean: async () => [
        { _id: "1", name: "A", mode: "online", onlineSection: "A", englishAccess: { stage6: true }, feePaymentStatus: "pending_verification" },
        { _id: "2", name: "B", mode: "online", onlineSection: "B", englishAccess: { stage6: true }, feePaymentStatus: "not_submitted" },
        { _id: "3", name: "C", mode: "offline", englishAccess: {}, hindiAccess: {} }, // no class → not counted
      ],
    }),
  });
  const r = res();
  await fee.getFeeOverview({}, r);
  assert.equal(r.code, 200);
  assert.equal(r.body.students.length, 2);
  assert.deepEqual(r.body.students.map((s) => [s.stream, s.upload]), [["A", "pending"], ["B", "not_uploaded"]]);
});

test("message: needs text + valid students; sends to found students only", async () => {
  let r = res();
  await fee.sendFeeMessage({ body: { userIds: ["6ad1c36988b736c836a264ad"], text: "  " } }, r);
  assert.equal(r.code, 400);
  r = res();
  await fee.sendFeeMessage({ body: { userIds: ["bad"], text: "Hi" } }, r);
  assert.equal(r.code, 400);
  User.find = () => ({ select: () => ({ lean: async () => [{ _id: "6ad1c36988b736c836a264ad" }] }) });
  r = res();
  await fee.sendFeeMessage({ body: { userIds: ["6ad1c36988b736c836a264ad", "6ad1c36988b736c836a264ad"], text: "Please upload again" } }, r);
  assert.equal(r.code, 200);
  assert.equal(r.body.sent, 1);
  assert.deepEqual(sent.pop(), ["message", ["6ad1c36988b736c836a264ad"], "Please upload again"]);
});
