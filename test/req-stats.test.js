// 📊 request stats: counts per route, ids folded, never breaks a request
process.env.TZ = "Asia/Kolkata";
process.env.JWT_SECRET = "test_secret_that_is_definitely_longer_than_32_chars";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/never-used";
process.env.ENFORCE_AUTH = "false";
const test = require("node:test");
const assert = require("node:assert/strict");
const rs = require("../utils/reqStats");

test("ids and numbers are folded so one screen = one line", () => {
  assert.equal(rs._internal.normalize("/api/users/65f1c0aa11bb22cc33dd44ee/attendance?x=1"), "/api/users/:id/attendance");
  assert.equal(rs._internal.normalize("/api/fee/9398315945"), "/api/fee/:num");
  assert.equal(rs._internal.normalize("/api/stage/3"), "/api/stage/:n");
});

test("real requests are counted per route; admin endpoint needs login", async () => {
  const { app, io, stopCrons } = require("../index");
  rs._internal.reset();
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (let i = 0; i < 3; i++) await fetch(`${base}/api/nothing-here/65f1c0aa11bb22cc33dd44ee`);
    await fetch(`${base}/`);
    const r = await fetch(`${base}/api/admin/server-stats`);
    assert.equal(r.status, 401);
    await new Promise((x) => setTimeout(x, 20));
    const s = rs._internal.summarize(new Map(), Date.now()); // shape check
    assert.equal(s.total, 0);
    const logs = [];
    const orig = console.log;
    console.log = (m) => logs.push(m);
    rs._internal.flush();
    console.log = orig;
    const out = logs.join("\n");
    assert.match(out, /📊 \[stats/);
    assert.match(out, /GET \/api\/nothing-here\/:id\s+3×/);
  } finally {
    server.close();
    io.close();
    stopCrons();
  }
});

test("traffic snapshot: top routes of this worker (for the admin Traffic screen)", () => {
  const rs = require("../utils/reqStats");
  rs._internal.reset();
  const fake = (method, url) => {
    const handlers = {};
    const res = { statusCode: 200, getHeader: () => 100, on: (e, f) => (handlers[e] = f) };
    rs.middleware({ method, originalUrl: url }, res, () => {});
    handlers.finish && handlers.finish();
  };
  fake("GET", "/api/clubs/my");
  fake("GET", "/api/clubs/my");
  fake("POST", "/api/rtc/prepare-call");
  const s = rs.snapshot();
  assert.equal(s.now.total, 3);
  assert.ok(s.now.rows.length <= 15);
  assert.equal(s.now.rows.find((r) => r.route === "GET /api/clubs/my").count, 2);
});
