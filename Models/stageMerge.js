const mongoose = require("mongoose");

// =====================================================
// TEMPORARY STAGE MERGE (Hindi; English online / offline since 27 Dec)
// Hindi has no sections, so the admin merges STAGES instead:
//   guestStage (trainer absent) students join hostStage's live class.
//   Example: Stage 2 → Stage 1. Several stages can join one host
//   (Stage 2, 3, 4 … 7 → Stage 1 = all 7 stages in one class).
// Attendance + practice are still saved in the student's own stage.
// =====================================================
const stageMergeSchema = new mongoose.Schema(
  {
    language: { type: String, enum: ["Hindi", "English"], default: "Hindi", required: true },
    // English only: "online" (live classes, per stream) or "offline" (classroom + rain-day online). Hindi: ""
    mode: { type: String, enum: ["", "online", "offline"], default: "" },
    // English: where the HOST class is. Usually the same as mode. "online" + hostSection
    // for an OFFLINE stage merged into an ONLINE stream (offline Stage 1 → online Stage 1 • E1)
    hostMode: { type: String, enum: ["", "online", "offline"], default: "" },
    hostSection: { type: String, default: "" }, // "A" … "E" (online host only)
    hostStage: { type: String, required: true }, // "stage1" — trainer present
    guestStage: { type: String, required: true }, // "stage2" — trainer absent
    isActive: { type: Boolean, default: true },
    mergedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    mergedByName: { type: String, default: "" },
  },
  { timestamps: true }
);

stageMergeSchema.index({ language: 1, guestStage: 1, isActive: 1 });
stageMergeSchema.index({ language: 1, hostStage: 1, isActive: 1 });

module.exports = mongoose.models.StageMerge || mongoose.model("StageMerge", stageMergeSchema);
