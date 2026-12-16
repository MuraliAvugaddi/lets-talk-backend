// 🗂 OFFICE DASHBOARDS: accountant (fees only) + quality check (reels, material, messages)
//   • admin / manager create them in "Staff Accounts"
//   • they log in to the admin panel only (never the trainer app / old apps)
//   • each one can open ONLY its own screens — no students control, no class powers
process.env.JWT_SECRET = "test_secret_that_is_definitely_longer_than_32_chars";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/never-used";
process.env.ENFORCE_AUTH = "false";

const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
mongoose.set("bufferCommands", false);

const User = require("../Models/users");
const { app, io, stopCrons } = require("../index");
const { signToken, forgetUser } = require("../middleware/authMiddleware");

let base, server;
test.before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  stopCrons();
  io.close();
  server.closeAllConnections();
  await new Promise((r) => server.close(() => r()));
  await mongoose.disconnect().catch(() => {});
});
const req = (method, path, body, token) =>
  fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", Connection: "close", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

// ---- tiny fake "users" collection --------------------------------------
const matches = (u, q) => {
  if (q._id && u._id !== String(q._id)) return false;
  if (q.phone && q.phone.$in && !q.phone.$in.includes(u.phone)) return false;
  if (typeof q.role === "string" && u.role !== q.role) return false;
  if (q.role && q.role.$in && !q.role.$in.includes(u.role)) return false;
  if (q.role && q.role.$nin && q.role.$nin.includes(u.role)) return false;
  return true;
};
let db = [];
const doc = (u) => ({
  ...u,
  toObject: function () {
    const { save, toObject, ...rest } = this;
    return rest;
  },
  save: async function () {
    const { save, toObject, ...rest } = this;
    Object.assign(u, rest);
  },
});
const lean = (v) => ({ select: () => ({ lean: async () => v }), lean: async () => v, then: (r, j) => Promise.resolve(v).then(r, j) });
User.find = (q) => lean(db.filter((u) => matches(u, q)).map(doc));
User.findOne = (q) => lean(db.find((u) => matches(u, q)) || null);
User.findById = (id) => {
  const u = db.find((x) => x._id === String(id)) || null;
  return lean(u ? doc(u) : null);
};
User.exists = async (q) => (db.find((u) => matches(u, q)) ? { _id: 1 } : null);
User.create = async (d) => {
  const u = { _id: `u${db.length + 1}`, ...d };
  db.push(u);
  return u;
};

const NUM = "9876543210";
const tok = {};
test.beforeEach(async () => {
  db = [
    { _id: "a1", name: "Owner", phone: "9000000001", role: "admin" },
    { _id: "c1", name: "Accounts Ravi", phone: "9000000002", role: "accountant" },
    { _id: "q1", name: "QC Priya", phone: "9000000003", role: "quality" },
    { _id: "65f1c0aa11bb22cc33dd44ee", name: "Student", phone: "9000000004", role: "student", mode: "online", onlineSection: "B", feeStatus: "unpaid" },
  ];
  for (const u of db) {
    forgetUser(u._id);
    tok[u.role] = signToken(u);
  }
});

test("admin creates an accountant and a quality-check account in Staff Accounts", async () => {
  let r = await req("POST", "/api/register", { name: "Accounts 2", phone: NUM, password: "acc12345", role: "accountant" }, tok.admin);
  assert.equal(r.status, 201, await r.text());
  r = await req("POST", "/api/register", { name: "QC 2", phone: NUM, password: "qc123456", role: "quality" }, tok.admin);
  assert.equal(r.status, 201, await r.text());
  assert.deepEqual(db.filter((u) => u.phone === NUM).map((u) => u.role).sort(), ["accountant", "quality"]);
  // a student without an admin token can never make one
  r = await req("POST", "/api/register", { name: "x", phone: "9111111111", password: "abc12345", role: "accountant" });
  assert.equal(r.status, 403);
});

test("accountant / quality log in to the admin panel — never the trainer app or an old app", async () => {
  const pw = await bcrypt.hash("same1234", 4);
  db.push({ _id: "c2", name: "Acc", phone: NUM, role: "accountant", password: pw });
  const login = async (appName) => req("POST", "/api/login", { phone: NUM, password: "same1234", ...(appName ? { app: appName } : {}) });
  let r = await login("manager");
  assert.equal(r.status, 200, await r.clone().text());
  assert.equal((await r.json()).role, "accountant");
  assert.notEqual((await login("trainer")).status, 200);
  assert.notEqual((await login("")).status, 200);
  assert.notEqual((await login("student")).status, 200);
});

test("💰 accountant: fee screens YES · content / students control / class powers NO", async () => {
  const yes = [
    ["GET", "/api/fee/pending-fees"],
    ["GET", "/api/fee/overview"],
    ["GET", "/api/fee/history/month?month=12-2026"],
    ["GET", "/api/admin/badges"],
  ];
  for (const [m, p] of yes) {
    const r = await req(m, p, undefined, tok.accountant);
    assert.notEqual(r.status, 403, `${m} ${p} should be allowed`);
    assert.notEqual(r.status, 401, `${m} ${p} should be allowed`);
  }
  const no = [
    ["POST", "/api/promo", {}],
    ["POST", "/api/stage-messages", {}],
    ["GET", "/api/admin/teachers"],
    ["POST", "/api/admin/promote", {}],
    ["POST", "/api/rtc/room/kick", {}],
    ["POST", "/api/rtc/room/mute", {}],
  ];
  for (const [m, p, b] of no) {
    const r = await req(m, p, b, tok.accountant);
    assert.equal(r.status, 403, `${m} ${p} must be blocked for the accountant`);
  }
});

test("💰 accountant can change ONLY the fee status — not the stream / mode of a student", async () => {
  const r = await req("PUT", "/api/admin/update-student-status", { userId: "65f1c0aa11bb22cc33dd44ee", feeStatus: "paid", onlineSection: "E", mode: "offline" }, tok.accountant);
  assert.equal(r.status, 200, await r.text());
  const s = db.find((u) => u._id === "65f1c0aa11bb22cc33dd44ee");
  assert.equal(s.feeStatus, "paid");
  assert.equal(s.onlineSection, "B"); // unchanged
  assert.equal(s.mode, "online"); // unchanged
});

test("✅ quality check: reels / material / messages YES · fees / students NO", async () => {
  for (const p of ["/api/promo", "/api/materials", "/api/stage-messages"]) {
    const r = await req("POST", p, {}, tok.quality);
    assert.notEqual(r.status, 403, `POST ${p} should be allowed`);
    assert.notEqual(r.status, 401, `POST ${p} should be allowed`);
  }
  const no = [
    ["GET", "/api/fee/pending-fees"],
    ["POST", "/api/fee/verify-fee", {}],
    ["GET", "/api/admin/all-students"],
    ["PUT", "/api/admin/update-student-status", { userId: "65f1c0aa11bb22cc33dd44ee", feeStatus: "paid" }],
    ["POST", "/api/rtc/room/end", {}],
  ];
  for (const [m, p, b] of no) {
    const r = await req(m, p, b, tok.quality);
    assert.equal(r.status, 403, `${m} ${p} must be blocked for quality check`);
  }
  assert.equal(db.find((u) => u._id === "65f1c0aa11bb22cc33dd44ee").feeStatus, "unpaid");
});
