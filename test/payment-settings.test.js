// 💳 Payment QR + UPI ID per online / offline, managed by admin.
//   CLUB_TEST_MONGO=mongodb://127.0.0.1:27078/x node --test test/payment-settings.test.js
process.env.JWT_SECRET = process.env.JWT_SECRET || "test_secret_that_is_definitely_longer_than_32_chars";
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const URI = process.env.CLUB_TEST_MONGO ? process.env.CLUB_TEST_MONGO.replace(/\/[^/]*$/, "/payset_test") : "";
if (!URI) {
  test("payment settings tests need CLUB_TEST_MONGO (skipped)", { skip: true }, () => {});
  return;
}

// fake Cloudinary (patched BEFORE the controller loads)
const cloud = require("../utils/cloudinary");
let n = 0;
const deleted = [];
cloud.uploadPaymentQr = async () => ({ url: `https://res.cloudinary.com/x/qr${++n}.png`, publicId: `qr${n}` });
cloud.deleteFromCloudinary = async (id) => deleted.push(id);

const pay = require("../Controllers/UserContollers/paymentSettingsController");

const call = (fn, req) =>
  new Promise((resolve) => {
    const res = {
      code: 200,
      status(c) { this.code = c; return this; },
      set() { return this; },
      json(b) { resolve({ code: this.code, body: b }); return this; },
    };
    Promise.resolve(fn({ io: null, body: {}, query: {}, params: {}, ...req }, res)).catch((e) => resolve({ code: 599, body: String(e) }));
  });
const admin = { name: "Admin", role: "admin" };
const img = { buffer: Buffer.from("png") };

test.before(async () => {
  await mongoose.connect(URI);
  await mongoose.connection.db.dropDatabase();
});
test.after(async () => {
  await mongoose.connection.db.dropDatabase();
  await mongoose.disconnect();
});

test("nothing set yet → empty (app shows the old built-in QR)", async () => {
  const r = await call(pay.getPaymentInfo, { query: { mode: "online" } });
  assert.equal(r.code, 200);
  assert.equal(r.body.qrUrl, "");
  assert.equal(r.body.upiId, "");
});

test("admin saves ONLINE QR + UPI → online students see it, offline does not", async () => {
  const s = await call(pay.updatePaymentSettings, {
    user: admin, params: { mode: "online" }, file: img,
    body: { upiId: " letsspeak@ybl ", payeeName: "Lets Speak with Surendra" },
  });
  assert.equal(s.code, 200, JSON.stringify(s.body));
  assert.equal(s.body.upiId, "letsspeak@ybl");
  const on = await call(pay.getPaymentInfo, { query: { mode: "online" } });
  assert.equal(on.body.qrUrl, "https://res.cloudinary.com/x/qr1.png");
  assert.equal(on.body.payeeName, "Lets Speak with Surendra");
  assert.equal(on.body.qrPublicId, undefined); // never sent to the app
  const off = await call(pay.getPaymentInfo, { query: { mode: "offline" } });
  assert.equal(off.body.qrUrl, "");
});

test("offline gets its own QR + UPI; the student's mode is used when no ?mode", async () => {
  await call(pay.updatePaymentSettings, { user: admin, params: { mode: "offline" }, file: img, body: { upiId: "branch.desk@okaxis" } });
  const r = await call(pay.getPaymentInfo, { user: { mode: "offline" } });
  assert.equal(r.body.mode, "offline");
  assert.equal(r.body.upiId, "branch.desk@okaxis");
  assert.equal(r.body.qrUrl, "https://res.cloudinary.com/x/qr2.png");
});

test("new QR replaces the old one (old image deleted); UPI unchanged when not sent", async () => {
  await call(pay.updatePaymentSettings, { user: admin, params: { mode: "online" }, file: img, body: {} });
  const on = await call(pay.getPaymentInfo, { query: { mode: "online" } });
  assert.equal(on.body.qrUrl, "https://res.cloudinary.com/x/qr3.png");
  assert.equal(on.body.upiId, "letsspeak@ybl");
  assert.ok(deleted.includes("qr1"));
});

test("wrong UPI ID / wrong mode are refused", async () => {
  let r = await call(pay.updatePaymentSettings, { user: admin, params: { mode: "online" }, body: { upiId: "9398315945" } });
  assert.equal(r.code, 400);
  r = await call(pay.updatePaymentSettings, { user: admin, params: { mode: "abroad" }, body: { upiId: "a@ybl" } });
  assert.equal(r.code, 400);
  const on = await call(pay.getPaymentInfo, { query: { mode: "online" } });
  assert.equal(on.body.upiId, "letsspeak@ybl");
});

test("admin list shows both; remove QR", async () => {
  const all = await call(pay.getPaymentSettings, { user: admin });
  assert.equal(all.body.online.upiId, "letsspeak@ybl");
  assert.equal(all.body.offline.upiId, "branch.desk@okaxis");
  assert.equal(all.body.online.updatedByName, "Admin");
  const d = await call(pay.deletePaymentQr, { user: admin, params: { mode: "offline" } });
  assert.equal(d.code, 200);
  const off = await call(pay.getPaymentInfo, { query: { mode: "offline" } });
  assert.equal(off.body.qrUrl, "");
  assert.equal(off.body.upiId, "branch.desk@okaxis");
  assert.ok(deleted.includes("qr2"));
});

test("🏦 bank account: saved, cleaned, shown to students of that mode", async () => {
  const s = await call(pay.updatePaymentSettings, {
    user: admin, params: { mode: "online" },
    body: { accountName: "Lets Speak with Surendra", accountNumber: "5010 0123-4567 89", ifsc: "hdfc0001234", bankName: "HDFC Bank", branch: "Dwaraka Nagar" },
  });
  assert.equal(s.code, 200, JSON.stringify(s.body));
  const on = await call(pay.getPaymentInfo, { query: { mode: "online" } });
  assert.equal(on.body.accountNumber, "50100123456789");
  assert.equal(on.body.ifsc, "HDFC0001234");
  assert.equal(on.body.accountName, "Lets Speak with Surendra");
  assert.equal(on.body.bankName, "HDFC Bank");
  assert.equal(on.body.upiId, "letsspeak@ybl"); // UPI untouched
  const off = await call(pay.getPaymentInfo, { query: { mode: "offline" } });
  assert.equal(off.body.accountNumber, "");
});

test("🏦 wrong account number / IFSC refused; account without IFSC refused; clear works", async () => {
  let r = await call(pay.updatePaymentSettings, { user: admin, params: { mode: "offline" }, body: { accountNumber: "12ab" } });
  assert.equal(r.code, 400);
  r = await call(pay.updatePaymentSettings, { user: admin, params: { mode: "offline" }, body: { accountNumber: "123456789", ifsc: "HDFC123" } });
  assert.equal(r.code, 400);
  r = await call(pay.updatePaymentSettings, { user: admin, params: { mode: "offline" }, body: { accountNumber: "123456789" } });
  assert.equal(r.code, 400);
  r = await call(pay.updatePaymentSettings, { user: admin, params: { mode: "online" }, body: { accountNumber: "", ifsc: "" } });
  assert.equal(r.code, 200);
  const on = await call(pay.getPaymentInfo, { query: { mode: "online" } });
  assert.equal(on.body.accountNumber, "");
});
