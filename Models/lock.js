// =====================================================
// 🔒 LOCK — "only one server/worker may do this right now" (utils/lock.js)
//   _id = the lock's name. A lock that is never released frees itself at `until`.
// =====================================================
const mongoose = require("mongoose");

const lockSchema = new mongoose.Schema(
  {
    _id: { type: String }, // lock name, e.g. "cron#1"
    owner: { type: String, required: true }, // host:pid of the holder
    until: { type: Date, required: true },
    expireAt: { type: Date, required: true }, // MongoDB deletes stale locks (TTL)
  },
  { versionKey: false }
);
lockSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.Lock || mongoose.model("Lock", lockSchema);
