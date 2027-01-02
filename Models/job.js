// =====================================================
// 📬 JOB — one piece of background work in the message queue (utils/jobs.js)
//   pending → running → done   (or failed after maxAttempts)
//   Finished jobs are removed by MongoDB itself after 3 days (TTL on finishedAt).
// =====================================================
const mongoose = require("mongoose");

const jobSchema = new mongoose.Schema(
  {
    type: { type: String, required: true }, // e.g. "push.users", "push.topic"
    payload: { type: mongoose.Schema.Types.Mixed, default: {} },
    status: { type: String, enum: ["pending", "running", "done", "failed"], default: "pending" },
    runAt: { type: Date, default: Date.now }, // not before this time (retries wait longer each time)
    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 5 },
    lockedUntil: { type: Date, default: null }, // a worker crashed? after this the job is picked up again
    lockedBy: { type: String, default: "" },
    lastError: { type: String, default: "" },
    dedupeKey: { type: String }, // same key twice → only one job (e.g. one reminder per student per day)
    finishedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

jobSchema.index({ status: 1, runAt: 1 }); // the worker's "what's next?" question
jobSchema.index({ dedupeKey: 1 }, { unique: true, partialFilterExpression: { dedupeKey: { $type: "string" } } });
jobSchema.index({ finishedAt: 1 }, { expireAfterSeconds: 3 * 24 * 3600 }); // auto-clean finished jobs

module.exports = mongoose.models.Job || mongoose.model("Job", jobSchema);
