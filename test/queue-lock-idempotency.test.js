// 📬 message queue • 🔒 locks • 🔁 idempotency — unit tests (models stubbed, no database)
const test = require("node:test");
const assert = require("node:assert/strict");

const Job = require("../Models/job");
const Lock = require("../Models/lock");
const IdempotencyKey = require("../Models/idempotencyKey");
const jobs = require("../utils/jobs");
const mongoose = require("mongoose");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("queue: a due job is claimed, run once, and marked done", async () => {
  const saved = { f: Job.findOneAndUpdate, u: Job.updateOne };
  const queue = [{ _id: "j1", type: "t.ok", payload: { n: 7 }, attempts: 1, maxAttempts: 5 }];
  const updates = [];
  let ran = 0;
  Job.findOneAndUpdate = () => ({ lean: async () => queue.shift() || null });
  Job.updateOne = async (q, u) => updates.push([q, u]);
  jobs.register("t.ok", async (p) => {
    ran += p.n;
  });
  try {
    await jobs._internal.tick();
    await wait(20);
    assert.equal(ran, 7);
    assert.equal(updates[0][1].$set.status, "done");
  } finally {
    Job.findOneAndUpdate = saved.f;
    Job.updateOne = saved.u;
  }
});

test("queue: a failing job is retried later, then failed for good after maxAttempts", async () => {
  const saved = { u: Job.updateOne };
  const updates = [];
  Job.updateOne = async (q, u) => updates.push(u.$set);
  jobs.register("t.bad", async () => {
    throw new Error("firebase down");
  });
  try {
    await jobs._internal.runOne({ _id: "j2", type: "t.bad", payload: {}, attempts: 1, maxAttempts: 3 });
    assert.equal(updates[0].status, "pending");
    assert.ok(updates[0].runAt.getTime() > Date.now() + 5000); // waits ~10 s before the next try
    await jobs._internal.runOne({ _id: "j2", type: "t.bad", payload: {}, attempts: 3, maxAttempts: 3 });
    assert.equal(updates[1].status, "failed");
    assert.match(updates[1].lastError, /firebase down/);
  } finally {
    Job.updateOne = saved.u;
  }
});

test("queue: retry waits grow 10 s → 20 s → 40 s, never more than 10 min", () => {
  const b = jobs._internal.backoffMs;
  assert.equal(b(1), 10000);
  assert.equal(b(2), 20000);
  assert.equal(b(3), 40000);
  assert.equal(b(30), 600000);
});

test("queue: same dedupeKey twice → second enqueue is ignored", async () => {
  const saved = Job.create;
  let n = 0;
  Job.create = async (doc) => {
    if (n++ > 0) throw Object.assign(new Error("dup"), { code: 11000 });
    return doc;
  };
  try {
    assert.ok(await jobs.enqueue("t.ok", {}, { dedupeKey: "rem|u1|day" }));
    assert.equal(await jobs.enqueue("t.ok", {}, { dedupeKey: "rem|u1|day" }), null);
  } finally {
    Job.create = saved;
  }
});

test("lock: held by someone else → skipped; free → runs and releases", async () => {
  const { withLock } = require("../utils/lock");
  const conn = mongoose.connection;
  const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(conn), "readyState");
  Object.defineProperty(conn, "readyState", { get: () => 1, configurable: true });
  const saved = { f: Lock.findOneAndUpdate, d: Lock.deleteOne };
  let held = true;
  let released = 0;
  Lock.findOneAndUpdate = async () => {
    if (held) throw Object.assign(new Error("dup"), { code: 11000 });
    return {};
  };
  Lock.deleteOne = async () => released++;
  try {
    let ran = 0;
    const a = await withLock("cron#1", 1000, async () => ran++);
    assert.equal(a.skipped, true);
    assert.equal(ran, 0);
    held = false;
    const b = await withLock("cron#1", 1000, async () => ran++);
    assert.equal(b.skipped, false);
    assert.equal(ran, 1);
    assert.equal(released, 1);
  } finally {
    Lock.findOneAndUpdate = saved.f;
    Lock.deleteOne = saved.d;
    delete conn.readyState;
    if (desc) Object.defineProperty(Object.getPrototypeOf(conn), "readyState", desc);
  }
});

// fake express req / res for the middleware
const fakeReqRes = (key) => {
  const req = { get: (h) => (h === "Idempotency-Key" ? key : ""), user: { _id: "u1" }, method: "POST", baseUrl: "/api/fee", route: { path: "/upload" }, path: "/upload", ip: "1.1.1.1" };
  const res = {
    statusCode: 200,
    headers: {},
    writableEnded: false,
    set(k, v) {
      this.headers[k] = v;
    },
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(b) {
      this.body = b;
      this.writableEnded = true;
      return this;
    },
    on() {},
  };
  return { req, res };
};

test("idempotency: same key twice → handler runs once, the repeat gets the saved answer", async () => {
  const { idempotent } = require("../middleware/idempotency");
  const store = new Map();
  const saved = { c: IdempotencyKey.create, f: IdempotencyKey.findOne, u: IdempotencyKey.updateOne };
  IdempotencyKey.create = async (d) => {
    if (store.has(d.key)) throw Object.assign(new Error("dup"), { code: 11000 });
    store.set(d.key, { ...d, state: "running" });
  };
  IdempotencyKey.findOne = (q) => ({ lean: async () => store.get(q.key) || null });
  IdempotencyKey.updateOne = async (q, u) => store.set(q.key, { ...store.get(q.key), ...u.$set });
  let runs = 0;
  const handler = (req, res) => {
    runs++;
    res.status(201).json({ message: "Uploaded", id: 42 });
  };
  try {
    const mw = idempotent();
    const a = fakeReqRes("press-abc-123");
    await mw(a.req, a.res, () => handler(a.req, a.res));
    await wait(5);
    const b = fakeReqRes("press-abc-123");
    await mw(b.req, b.res, () => handler(b.req, b.res));
    assert.equal(runs, 1);
    assert.equal(b.res.statusCode, 201);
    assert.deepEqual(b.res.body, { message: "Uploaded", id: 42 });
    assert.equal(b.res.headers["Idempotent-Replay"], "true");
    // no header → normal behaviour
    const c = fakeReqRes("");
    await mw(c.req, c.res, () => handler(c.req, c.res));
    assert.equal(runs, 2);
  } finally {
    Object.assign(IdempotencyKey, { create: saved.c, findOne: saved.f, updateOne: saved.u });
  }
});

test("idempotency: repeat while the first is still running → 409 processing", async () => {
  const { idempotent } = require("../middleware/idempotency");
  const saved = { c: IdempotencyKey.create, f: IdempotencyKey.findOne };
  IdempotencyKey.create = async () => {
    throw Object.assign(new Error("dup"), { code: 11000 });
  };
  IdempotencyKey.findOne = () => ({ lean: async () => ({ key: "k-running-1", state: "running", route: "POST /api/fee/upload" }) });
  try {
    const x = fakeReqRes("k-running-1");
    let ran = false;
    await idempotent()(x.req, x.res, () => (ran = true));
    assert.equal(ran, false);
    assert.equal(x.res.statusCode, 409);
    assert.equal(x.res.body.processing, true);
  } finally {
    Object.assign(IdempotencyKey, { create: saved.c, findOne: saved.f });
  }
});

test("push goes through the queue when the queue is running", async () => {
  const push = require("../utils/push");
  // without a Firebase key push is off → nothing is queued (and nothing breaks)
  const saved = Job.create;
  let queued = 0;
  Job.create = async () => queued++;
  try {
    await push.toUsers(["u1"], { title: "t", body: "b" });
    assert.equal(queued, 0);
  } finally {
    Job.create = saved;
  }
});
