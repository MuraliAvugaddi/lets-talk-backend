// =====================================================
// 🗣 CLUB MERGE (for today / until unmerged)
// The Stage 1 club trainer is absent → merge "English Stage 1 Club" into
// "English Stage 2 Club": Stage 1 club members join Stage 2's club room.
// Several clubs can join one host. Club attendance stays in their OWN club.
// =====================================================
const mongoose = require("mongoose");

const clubMergeSchema = new mongoose.Schema(
  {
    language: { type: String, enum: ["English", "Hindi"], required: true },
    hostStage: { type: String, required: true }, // club with trainer present
    guestStage: { type: String, required: true }, // club whose trainer is absent
    isActive: { type: Boolean, default: true },
    mergedByName: { type: String, default: "" },
    endedByName: { type: String, default: "" },
    endedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

clubMergeSchema.index({ language: 1, guestStage: 1, isActive: 1 });
clubMergeSchema.index({ language: 1, hostStage: 1, isActive: 1 });

module.exports = mongoose.models.ClubMerge || mongoose.model("ClubMerge", clubMergeSchema);
