// =====================================================
// 🔒 LOCKS — only ONE worker / server does a job at a time
//
//   const { withLock } = require("./utils/lock");
//   await withLock("monthly-fee", 10 * 60 * 1000, async () => { … });
//
// • Works across all workers AND across servers (the lock lives in MongoDB).
// • If the holder crashes, the lock frees itself after `ttlMs`.
// • Busy → the function is skipped (returns { skipped: true }), never waits.
// =====================================================
const os = require("os");
const Lock = require("../Models/lock");

const ME = `${os.hostname()}:${process.pid}`;

/** try to take the lock → true / false (never throws) */
const acquire = async (name, ttlMs = 10 * 60 * 1000) => {
  // database not connected (tests / startup) → nothing to lock against, let the work try itself
  if (require("mongoose").connection.readyState !== 1) return true;
  const now = new Date();
  const until = new Date(now.getTime() + ttlMs);
  try {
    // free (missing or expired) → take it. Held by someone else → upsert hits the unique _id → false
    await Lock.findOneAndUpdate(
      { _id: name, until: { $lt: now } },
      { $set: { owner: ME, until, expireAt: new Date(until.getTime() + 60 * 1000) } },
      { upsert: true, new: true }
    );
    return true;
  } catch (e) {
    if (e && e.code === 11000) return false; // someone else holds it
    console.warn(`🔒 lock ${name}: ${e.message}`);
    return false;
  }
};

/** give the lock back (only if we still hold it) */
const release = async (name) => {
  try {
    await Lock.deleteOne({ _id: name, owner: ME });
  } catch (_) {}
};

/** run fn only if we got the lock; always release afterwards */
const withLock = async (name, ttlMs, fn) => {
  if (!(await acquire(name, ttlMs))) return { skipped: true };
  try {
    return { skipped: false, value: await fn() };
  } finally {
    await release(name);
  }
};

module.exports = { acquire, release, withLock, _internal: { ME } };
