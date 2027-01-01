const mongoose = require("mongoose");

// 🗣 Who may see / join a club.
// A trainer or the admin / manager gives a student access to ONE club stage
// (1–7) per language. No row → the student does not see any club.
const clubAccessSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    userName: { type: String, default: "" },
    language: { type: String, enum: ["English", "Hindi"], required: true },
    stage: { type: String, enum: ["stage1", "stage2", "stage3", "stage4", "stage5", "stage6", "stage7"], required: true },
    note: { type: String, default: "" }, // why (optional, e.g. "speaking is weak")
    grantedById: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    grantedByName: { type: String, default: "" },
    grantedByRole: { type: String, default: "" }, // teacher | manager | admin
    grantedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

clubAccessSchema.index({ userId: 1, language: 1 }, { unique: true });
clubAccessSchema.index({ language: 1, stage: 1 });

module.exports = mongoose.models.ClubAccess || mongoose.model("ClubAccess", clubAccessSchema);
