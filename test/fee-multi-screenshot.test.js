// Run: npm test — UPI limit: ₹2,000 + ₹700 as 2 screenshots · student says the amount ·
// manager approves each · removes one approved by mistake → student uploads again
process.env.JWT_SECRET = process.env.JWT_SECRET || "test_secret_that_is_definitely_longer_than_32_chars";
const test = require("node:test");
const assert = require("node:assert/strict");

const cl = require("../utils/cloudinary");
const deleted = [];
let n = 0;
cl.uploadBufferToCloudinary = async () => {
  n++;
  return { secure_url: `https://x/${n}.jpg`, public_id: `fees/${n}` };
};
cl.deleteFromCloudinary = async (id) => deleted.push(id);

const notify = require("../utils/notify");
const sent = [];
notify.feeRejected = (id, r) => sent.push(["rejected", r]);
notify.feeRemoved = (id, r) => sent.push(["removed", r]);
notify.feeApproved = () => sent.push(["approved"]);
notify.feePartial = (id, amount, left, total) => sent.push(["partial", amount, left, total]);

const feeMonth = require("../utils/feeMonth");
feeMonth._ready = () => false; // no DB here

const User = require("../Models/users");
const fee = require("../Controllers/UserContollers/feeController");
const ID = "6ad1c36988b736c836a264ad";

let user;
const fresh = (extra = {}) => {
  n = 0; // screenshot numbers start at 1 for every test
  return {
  _id: ID,
  role: "student",
  name: "Ayush",
  feeStatus: "unpaid",
  feePaymentStatus: "not_submitted",
  feePaymentScreenshot: "",
  feeScreenshotPublicId: "",
  feeLanguage: "",
  feeAmountDue: 0,
  feeAmountPaid: 0,
  feePayments: [],
  feePending: [],
  englishAccess: { stage3: true },
  hindiAccess: {},
  save: async function () { return this; },
  ...extra,
  };
};
User.findById = async () => user;

const res = () => {
  const r = { code: 200, body: null };
  r.status = (c) => ((r.code = c), r);
  r.json = (b) => ((r.body = b), r);
  return r;
};
const upload = async (body) => {
  const r = res();
  await fee.uploadFeeScreenshot({ body: { userId: ID, language: "English", ...body }, file: { buffer: Buffer.from("x") } }, r);
  return r;
};

test("₹2,000 + ₹700: two screenshots wait together, each with the student's amount", async () => {
  user = fresh();
  let r = await upload({ amount: "2000" });
  assert.equal(r.code, 200);
  r = await upload({ amount: "700", add: "1" });
  assert.equal(r.code, 200);
  assert.equal(user.feePaymentStatus, "pending_verification");
  assert.deepEqual(user.feePending.map((p) => [p.amount, p.url]), [[2000, "https://x/1.jpg"], [700, "https://x/2.jpg"]]);
  assert.equal(user.feePaymentScreenshot, "https://x/2.jpg"); // newest (old admin apps show this one)
  // the student sees both, never the Cloudinary ids
  assert.equal(r.body.feePending.length, 2);
  assert.equal(r.body.feePending[0].publicId, undefined);
  assert.equal(r.body.maxPending, 3);
});

test("max 3 screenshots waiting", async () => {
  user = fresh();
  await upload({ amount: "1000" });
  await upload({ amount: "1000", add: "1" });
  await upload({ amount: "700", add: "1" });
  const r = await upload({ amount: "1", add: "1" });
  assert.equal(r.code, 400);
  assert.equal(user.feePending.length, 3);
});

test("old app (no add) still REPLACES the waiting screenshot and deletes the old file", async () => {
  user = fresh();
  deleted.length = 0;
  await upload({});
  await upload({});
  assert.equal(user.feePending.length, 1);
  assert.equal(deleted.length, 1);
});

test("student deletes only the wrong one (?index=0); the other keeps waiting", async () => {
  user = fresh();
  deleted.length = 0;
  await upload({ amount: "2000" });
  await upload({ amount: "700", add: "1" });
  const r = res();
  await fee.deleteMyFeeScreenshot({ query: { userId: ID, index: "0" }, body: {} }, r);
  assert.equal(r.code, 200);
  assert.deepEqual(user.feePending.map((p) => p.amount), [700]);
  assert.equal(user.feePaymentStatus, "pending_verification");
  assert.equal(user.feePaymentScreenshot, user.feePending[0].url);
  assert.equal(deleted.length, 1);
});

test("manager approves both with their own amounts → 2 payments, fully paid", async () => {
  user = fresh();
  await upload({ amount: "2000" });
  await upload({ amount: "700", add: "1" });
  sent.length = 0;
  const r = res();
  await fee.verifyFeePayment({ body: { userId: ID, status: "verified", amounts: [2000, 700], totalFee: 2700 }, user: { _id: "m", name: "Accountant" } }, r);
  assert.equal(r.code, 200);
  assert.equal(user.feeStatus, "paid");
  assert.equal(user.feeAmountPaid, 2700);
  assert.deepEqual(user.feePayments.map((p) => [p.amount, p.screenshot, p.byName]), [
    [2000, "https://x/1.jpg", "Accountant"],
    [700, "https://x/2.jpg", "Accountant"],
  ]);
  assert.equal(user.feePending.length, 0);
  assert.deepEqual(sent.pop(), ["approved"]);
});

test("manager changes the amount (student said ₹700, only ₹500 came) → half paid, ₹200 left", async () => {
  user = fresh();
  await upload({ amount: "2000" });
  await upload({ amount: "700", add: "1" });
  sent.length = 0;
  const r = res();
  await fee.verifyFeePayment({ body: { userId: ID, status: "verified", amounts: [2000, 500], totalFee: 2700 } }, r);
  assert.equal(user.feePaymentStatus, "partial");
  assert.equal(user.feeAmountPaid, 2500);
  assert.deepEqual(sent.pop(), ["partial", 2500, 200, 2700]);
});

test("₹0 for a screenshot = not a payment (left out); screenshots changed meanwhile → 409", async () => {
  user = fresh();
  await upload({ amount: "2700" });
  await upload({ amount: "2700", add: "1" }); // same payment sent twice
  let r = res();
  await fee.verifyFeePayment({ body: { userId: ID, status: "verified", amounts: [2700] } }, r);
  assert.equal(r.code, 409);
  r = res();
  await fee.verifyFeePayment({ body: { userId: ID, status: "verified", amounts: [2700, 0], totalFee: 2700 } }, r);
  assert.equal(r.code, 200);
  assert.equal(user.feePayments.length, 1);
  assert.equal(user.feeStatus, "paid");
});

test("old admin app: one amount for 2 screenshots → the student's amounts are used when they add up", async () => {
  user = fresh();
  await upload({ amount: "2000" });
  await upload({ amount: "700", add: "1" });
  const r = res();
  await fee.verifyFeePayment({ body: { userId: ID, status: "verified", amount: 2700, totalFee: 2700 } }, r);
  assert.deepEqual(user.feePayments.map((p) => p.amount), [2000, 700]);
});

test("approved by mistake → remove ONE: ₹2,000 stays, ₹700 removed → half paid + student told to upload again", async () => {
  user = fresh();
  await upload({ amount: "2000" });
  await upload({ amount: "700", add: "1" });
  await fee.verifyFeePayment({ body: { userId: ID, status: "verified", amounts: [2000, 700], totalFee: 2700 } }, res());
  sent.length = 0;
  const r = res();
  await fee.removeFeePayment({ body: { userId: ID, index: 1, reason: "Screenshot is not clear" } }, r);
  assert.equal(r.code, 200);
  assert.equal(user.feeStatus, "unpaid");
  assert.equal(user.feePaymentStatus, "partial");
  assert.equal(user.feeAmountPaid, 2000);
  assert.equal(r.body.feeBalance, 700);
  assert.equal(user.feeRejectReason, "Screenshot is not clear");
  assert.deepEqual(sent.pop(), ["removed", "Screenshot is not clear"]);
  // the student can upload the ₹700 again
  const up = await upload({ amount: "700" });
  assert.equal(up.code, 200);
  assert.equal(user.feePaymentStatus, "pending_verification");
});

test("remove ALL this month → back to 'upload again' (rejected + reason), nothing counted", async () => {
  user = fresh();
  await upload({ amount: "2700" });
  await fee.verifyFeePayment({ body: { userId: ID, status: "verified", amounts: [2700], totalFee: 2700 } }, res());
  const r = res();
  await fee.removeFeePayment({ body: { userId: ID, all: true, reason: "Payment not received in our account" } }, r);
  assert.equal(r.code, 200);
  assert.equal(user.feeStatus, "unpaid");
  assert.equal(user.feePaymentStatus, "rejected");
  assert.equal(user.feeAmountPaid, 0);
  assert.equal(user.feePayments.length, 0);
  assert.equal(r.body.feeRejectReason, "Payment not received in our account");
  // a new upload replaces the removed one and is not blocked
  const up = await upload({ amount: "2700" });
  assert.equal(up.code, 200);
  assert.equal(user.feePending.length, 1);
});

test("removing a duplicate keeps the fee fully paid (no 'upload again' message)", async () => {
  user = fresh();
  await upload({ amount: "2700" });
  await upload({ amount: "2700", add: "1" });
  await fee.verifyFeePayment({ body: { userId: ID, status: "verified", amounts: [2700, 2700], totalFee: 2700 } }, res());
  sent.length = 0;
  const r = res();
  await fee.removeFeePayment({ body: { userId: ID, index: 1, reason: "Same payment twice" } }, r);
  assert.equal(user.feeStatus, "paid");
  assert.equal(user.feeAmountPaid, 2700);
  assert.equal(sent.length, 0);
});

test("remove: bad id / bad index / nothing approved → 400", async () => {
  let r = res();
  await fee.removeFeePayment({ body: { userId: "x" } }, r);
  assert.equal(r.code, 400);
  user = fresh();
  r = res();
  await fee.removeFeePayment({ body: { userId: ID, index: 3 } }, r);
  assert.equal(r.code, 400);
  r = res();
  await fee.removeFeePayment({ body: { userId: ID, all: true } }, r);
  assert.equal(r.code, 400);
});

test("an upload from before this change (single screenshot, no list) is still handled", async () => {
  user = fresh({ feePaymentStatus: "pending_verification", feePaymentScreenshot: "https://x/old.jpg", feeScreenshotPublicId: "fees/old", feePending: [] });
  const pend = fee._internal.pendingOf(user);
  assert.deepEqual(pend.map((p) => p.url), ["https://x/old.jpg"]);
  const r = res();
  await fee.verifyFeePayment({ body: { userId: ID, status: "verified", amount: 2700, totalFee: 2700 } }, r);
  assert.equal(user.feePayments[0].screenshot, "https://x/old.jpg");
  assert.equal(user.feeStatus, "paid");
});

test("admin lists show the waiting screenshots with amounts (no Cloudinary ids)", () => {
  const [row] = fee._internal.withLanguage([
    {
      _id: ID,
      mode: "online",
      onlineSection: "A",
      englishAccess: { stage3: true },
      hindiAccess: {},
      feePaymentStatus: "pending_verification",
      feePaymentScreenshot: "https://x/2.jpg",
      feeScreenshotPublicId: "fees/2",
      feePending: [
        { url: "https://x/1.jpg", publicId: "fees/1", amount: 2000 },
        { url: "https://x/2.jpg", publicId: "fees/2", amount: 700 },
      ],
      feePayments: [],
    },
  ]);
  assert.deepEqual(row.feePending.map((p) => [p.url, p.amount]), [["https://x/1.jpg", 2000], ["https://x/2.jpg", 700]]);
  assert.equal(row.feePending[0].publicId, undefined);
  assert.equal(row.feeScreenshotPublicId, undefined);
});
