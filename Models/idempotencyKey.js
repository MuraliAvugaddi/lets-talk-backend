// =====================================================
// 🔁 IDEMPOTENCY KEY — a button pressed twice must act once (middleware/idempotency.js)
//   The app sends "Idempotency-Key: <random id>" with one press. The first request runs
//   and its answer is saved here; a repeat with the same key gets the SAME answer back.
//   Keys are removed by MongoDB after 24 hours (TTL).
// =====================================================
const mongoose = require("mongoose");

const idempotencyKeySchema = new mongoose.Schema(
  {
    key: { type: String, required: true },
    userId: { type: String, default: "" }, // keys are per user (two users can't collide)
    route: { type: String, default: "" }, // "POST /api/fee/upload-screenshot"
    state: { type: String, enum: ["running", "done"], default: "running" },
    status: { type: Number, default: 0 }, // saved HTTP status
    body: { type: mongoose.Schema.Types.Mixed, default: null }, // saved JSON answer
    createdAt: { type: Date, default: Date.now },
  },
  { versionKey: false }
);
idempotencyKeySchema.index({ userId: 1, key: 1 }, { unique: true });
idempotencyKeySchema.index({ createdAt: 1 }, { expireAfterSeconds: 24 * 3600 });

module.exports = mongoose.models.IdempotencyKey || mongoose.model("IdempotencyKey", idempotencyKeySchema);
