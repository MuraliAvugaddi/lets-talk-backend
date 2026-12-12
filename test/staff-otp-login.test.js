// Run: npm test — trainer / admin 2-step login: password → OTP → token
process.env.JWT_SECRET = process.env.JWT_SECRET || "test_secret_that_is_definitely_longer_than_32_chars";
process.env.MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:1/never-used";

const test = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcryptjs");

const OtpCode = require("../Models/otpCode");
const User = require("../Models/users");
const store = new Map();
const key = (q) => `${q.phone}|${q.purpose}`;
OtpCode.findOne = async (q) => {
  const r = store.get(key(q));
  return r ? { ...r, save: async function () { store.set(key(q), { ...this }); } } : null;
};
OtpCode.updateOne = async (q, u) => {
  store.set(key(q), { ...(store.get(key(q)) || q), ...u.$set });
};
User.exists = async () => false;

const otp = require("../Controllers/UserContollers/otpController");
const sms = [];
otp._send = async (phone, code) => {
  sms.push({ phone, code });
  return { ok: true };
};

const hashPw = bcrypt.hashSync("secret12", 4);
const trainer = { _id: "6ad1c36988b736c836a264aa", name: "Anu", role: "teacher", phone: "9876543210", password: hashPw };
const student = { _id: "6ad1c36988b736c836a264bb", name: "Ravi", role: "student", phone: "9123456780", password: hashPw };
User.find = async (q) => [trainer, student].filter((u) => q.phone.$in.includes(u.phone));
User.findById = async (id) => [trainer, student].find((u) => u._id === String(id)) || null;

const auth = require("../Controllers/UserContollers/authController");
const { resolveUser } = require("../middleware/authMiddleware");

const call = async (fn, body) => {
  const out = {};
  const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } };
  await fn({ body, get: () => "" }, res);
  return out;
};

test("trainer app (twoStep): password → code sent, NO token yet → right code → token", async () => {
  const a = await call(auth.loginUser, { phone: "9876543210", password: "secret12", app: "trainer", twoStep: true });
  assert.equal(a.code, 200);
  assert.equal(a.body.otpRequired, true);
  assert.equal(a.body.token, undefined);
  assert.ok(a.body.loginTicket);
  assert.equal(sms.length, 1);
  assert.equal(sms[0].phone, "9876543210"); // code goes to the account's own number

  // the ticket is NOT a login token
  const r = await resolveUser(a.body.loginTicket);
  assert.equal(r.status, 401);

  const code = sms[0].code;
  const bad = await call(auth.verifyStaffLoginOtp, { loginTicket: a.body.loginTicket, otp: code === "000000" ? "111111" : "000000" });
  assert.equal(bad.code, 400);
  const ok = await call(auth.verifyStaffLoginOtp, { loginTicket: a.body.loginTicket, otp: code });
  assert.equal(ok.code, 200);
  assert.ok(ok.body.token);
  assert.equal(ok.body.role, "teacher");

  // code works only once
  const again = await call(auth.verifyStaffLoginOtp, { loginTicket: a.body.loginTicket, otp: code });
  assert.equal(again.code, 400);
});

test("wrong password → no code sent", async () => {
  const before = sms.length;
  const a = await call(auth.loginUser, { phone: "9876543210", password: "nope", app: "trainer", twoStep: true });
  assert.equal(a.code, 401);
  assert.equal(sms.length, before);
});

test("bad / expired ticket → restart", async () => {
  const a = await call(auth.verifyStaffLoginOtp, { loginTicket: "x.y.z", otp: "123456" });
  assert.equal(a.code, 401);
  assert.equal(a.body.restart, true);
});

test("the app can never ask for a 'login' code itself", async () => {
  const a = await call(otp.sendOtp, { phone: "9876543210", purpose: "login" });
  assert.equal(a.code, 400);
  const b = await call(otp.verifyOtp, { phone: "9876543210", purpose: "login", otp: "123456" });
  assert.equal(b.code, 400);
});

test("old trainer app (no twoStep) → still password only, until STAFF_OTP_REQUIRED=true", async () => {
  store.clear();
  const a = await call(auth.loginUser, { phone: "9876543210", password: "secret12", app: "trainer" });
  assert.equal(a.code, 200);
  assert.ok(a.body.token);
  process.env.STAFF_OTP_REQUIRED = "true";
  const b = await call(auth.loginUser, { phone: "9876543210", password: "secret12", app: "trainer" });
  assert.equal(b.code, 426);
  delete process.env.STAFF_OTP_REQUIRED;
});

test("students are never asked for a login code", async () => {
  const a = await call(auth.loginUser, { phone: "9123456780", password: "secret12", app: "student", twoStep: true });
  assert.equal(a.code, 200);
  assert.ok(a.body.token);
});
