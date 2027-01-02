// =====================================================
// 📬 MESSAGE QUEUE (background jobs) — no Redis needed, jobs live in MongoDB
//
//   jobs.register("push.users", async (payload) => { … });     // what to do
//   await jobs.enqueue("push.users", { ids, msg });            // do it in the background
//   await jobs.enqueue("reminder", p, { delayMs: 60_000, dedupeKey: "rem|u1|2027-01-02" });
//
// Why: the API answers at once, the slow part (sending 1,500 notifications,
// calling SMS / Cloudinary …) runs behind. If it fails it is RETRIED
// (after 10 s, 20 s, 40 s … up to 10 min), 5 tries by default.
//
// How it stays safe with 4 workers / many servers:
//   a worker CLAIMS a job with one atomic findOneAndUpdate (pending → running),
//   so two workers can never take the same job. A claimed job is "locked" for
//   LOCK_MS; if that worker dies, another picks the job up after that.
//
// jobs.start() is called once MongoDB is connected (index.js). Before start()
// (and in tests) nothing runs in the background — callers fall back to doing the
// work directly (see utils/push.js).
// =====================================================
const os = require("os");
const Job = require("../Models/job");

const ME = `${os.hostname()}:${process.pid}`;
const LOCK_MS = 2 * 60 * 1000; // a job may run this long before another worker may retry it
const POLL_MS = Number(process.env.JOBS_POLL_MS) || 1000;
const CONCURRENCY = Number(process.env.JOBS_CONCURRENCY) || 4; // jobs at the same time per worker

const handlers = new Map();
let timer = null;
let busy = 0;
let started = false;

const register = (type, fn) => handlers.set(type, fn);
const isRunning = () => started;

/** add a job. dedupeKey → a second job with the same key is ignored. Returns the job or null. */
const enqueue = async (type, payload = {}, { delayMs = 0, dedupeKey, maxAttempts = 5 } = {}) => {
  try {
    return await Job.create({
      type,
      payload,
      runAt: new Date(Date.now() + Math.max(0, delayMs)),
      maxAttempts,
      ...(dedupeKey ? { dedupeKey: String(dedupeKey) } : {}),
    });
  } catch (e) {
    if (e && e.code === 11000) return null; // same dedupeKey already queued → fine
    throw e;
  }
};

/** wait longer after every failure: 10 s, 20 s, 40 s … max 10 min */
const backoffMs = (attempts) => Math.min(10 * 60 * 1000, 10 * 1000 * 2 ** Math.max(0, attempts - 1));

/** take the next due job (atomic → never two workers on one job) */
const claim = () => {
  const now = new Date();
  return Job.findOneAndUpdate(
    {
      $or: [
        { status: "pending", runAt: { $lte: now } },
        { status: "running", lockedUntil: { $lt: now } }, // its worker died → retry
      ],
    },
    { $set: { status: "running", lockedBy: ME, lockedUntil: new Date(now.getTime() + LOCK_MS) }, $inc: { attempts: 1 } },
    { sort: { runAt: 1 }, new: true }
  ).lean();
};

/** run one job and record the outcome */
const runOne = async (job) => {
  const fn = handlers.get(job.type);
  try {
    if (!fn) throw new Error(`no handler for "${job.type}"`);
    await fn(job.payload || {}, job);
    await Job.updateOne({ _id: job._id }, { $set: { status: "done", finishedAt: new Date(), lockedUntil: null, lastError: "" } });
  } catch (e) {
    const msg = String((e && e.message) || e).slice(0, 500);
    const last = job.attempts >= job.maxAttempts;
    await Job.updateOne(
      { _id: job._id },
      {
        $set: last
          ? { status: "failed", finishedAt: new Date(), lockedUntil: null, lastError: msg }
          : { status: "pending", runAt: new Date(Date.now() + backoffMs(job.attempts)), lockedUntil: null, lastError: msg },
      }
    );
    console.warn(`📬 job ${job.type} ${last ? "FAILED for good" : `failed (try ${job.attempts}/${job.maxAttempts}), will retry`}: ${msg}`);
  }
};

/** one poll: fill free slots with due jobs */
const tick = async () => {
  try {
    while (busy < CONCURRENCY) {
      const job = await claim();
      if (!job) break;
      busy++;
      runOne(job).finally(() => busy--);
    }
  } catch (e) {
    console.warn(`📬 queue poll: ${e.message}`);
  }
};

const start = () => {
  if (started) return;
  started = true;
  timer = setInterval(tick, POLL_MS);
  if (timer.unref) timer.unref();
  console.log(`📬 Job queue started (${CONCURRENCY} at a time, poll ${POLL_MS} ms)`);
};

const stop = () => {
  if (timer) clearInterval(timer);
  timer = null;
  started = false;
};

/** numbers for the Traffic screen */
const stats = async () => {
  const rows = await Job.aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }]);
  const out = { pending: 0, running: 0, done: 0, failed: 0 };
  for (const r of rows) out[r._id] = r.n;
  const lastFailed = await Job.find({ status: "failed" }).sort({ finishedAt: -1 }).limit(5).select("type lastError finishedAt attempts").lean();
  return { ...out, lastFailed };
};

module.exports = { register, enqueue, start, stop, isRunning, stats, _internal: { claim, runOne, tick, backoffMs, handlers } };
