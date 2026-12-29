// 👥 one phone number: student + trainer + manager + admin (one of each kind)
//    e.g. the owner (admin) makes a trainer + student account on his own number to test the apps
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
const { signToken } = require("../middleware/authMiddleware");
const { sameKindFilter } = require("../utils/accountSide");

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
const call = (path, body, token) =>
  fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Connection: "close", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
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
const doc = (u) => ({ ...u, save: async function () {} });
const lean = (v) => ({ select: () => ({ lean: async () => v }), lean: async () => v, then: (r, j) => Promise.resolve(v).then(r, j) });
User.find = (q) => lean(db.filter((u) => matches(u, q)).map(doc));
User.findOne = (q) => lean(db.find((u) => matches(u, q)) || null);
User.findById = (id) => lean(db.find((u) => u._id === String(id)) || null);
User.exists = async (q) => (db.find((u) => matches(u, q)) ? { _id: 1 } : null);
User.create = async (d) => {
  const u = { _id: `u${db.length + 1}`, ...d };
  db.push(u);
  return u;
};

const OWNER = "9398315945";
let adminToken;
test.beforeEach(async () => {
  db = [{ _id: "a1", name: "Venkat", phone: OWNER, role: "admin", password: await bcrypt.hash("admin123", 4) }];
  adminToken = signToken(db[0]);
});

test("admin can create a TRAINER account on his own number", async () => {
  const r = await call("/api/register", { name: "Venkat (trainer test)", phone: OWNER, password: "train123", role: "teacher" }, adminToken);
  assert.equal(r.status, 201, await r.text());
  assert.deepEqual(db.map((u) => u.role).sort(), ["admin", "teacher"]);
});

test("…and a MANAGER account and a STUDENT account on the same number", async () => {
  let r = await call("/api/register", { name: "Venkat (manager)", phone: OWNER, password: "mgr12345", role: "manager" }, adminToken);
  assert.equal(r.status, 201, await r.text());
  r = await call("/api/register", { name: "Venkat (student)", phone: OWNER, password: "stud1234", app: "student" });
  assert.equal(r.status, 201, await r.text());
  assert.deepEqual(db.map((u) => u.role).sort(), ["admin", "manager", "student"]);
});

test("but never TWO trainer accounts on one number", async () => {
  await call("/api/register", { name: "T1", phone: OWNER, password: "train123", role: "teacher" }, adminToken);
  const r = await call("/api/register", { name: "T2", phone: OWNER, password: "train456", role: "teacher" }, adminToken);
  assert.equal(r.status, 400);
  assert.match((await r.json()).message, /trainer account/);
});

test("same number + same password: each app opens its own account", async () => {
  const pw = await bcrypt.hash("same1234", 4);
  db = [
    { _id: "a1", name: "Venkat", phone: OWNER, role: "admin", password: pw },
    { _id: "t1", name: "Venkat", phone: OWNER, role: "teacher", password: pw },
    { _id: "s1", name: "Venkat", phone: OWNER, role: "student", password: pw },
  ];
  const login = async (app) => (await (await call("/api/login", { phone: OWNER, password: "same1234", ...(app ? { app } : {}) })).json()).role;
  assert.equal(await login("manager"), "admin"); // admin panel
  assert.equal(await login("trainer"), "teacher"); // trainer app
  assert.equal(await login("student"), "student"); // student app
  assert.equal(await login(""), "teacher"); // old app without "app" → trainer, like before
});

test("admin panel: manager account is picked when there is no admin account", async () => {
  const pw = await bcrypt.hash("same1234", 4);
  db = [
    { _id: "t1", name: "Ramesh", phone: OWNER, role: "teacher", password: pw },
    { _id: "m1", name: "Ramesh", phone: OWNER, role: "manager", password: pw },
  ];
  const r = await (await call("/api/login", { phone: OWNER, password: "same1234", app: "manager" })).json();
  assert.equal(r.role, "manager");
  const t = await (await call("/api/login", { phone: OWNER, password: "same1234", app: "trainer" })).json();
  assert.equal(t.role, "teacher");
});

test("filters: one of each kind", () => {
  assert.deepEqual(sameKindFilter("teacher"), { role: "teacher" });
  assert.deepEqual(sameKindFilter("admin"), { role: "admin" });
  // 🗂 office accounts (accountant / quality) are on the staff side too — never counted as students
  assert.deepEqual(sameKindFilter("student"), { role: { $nin: ["teacher", "manager", "mentor", "admin", "accountant", "quality"] } });
  assert.deepEqual(sameKindFilter("accountant"), { role: "accountant" });
});
