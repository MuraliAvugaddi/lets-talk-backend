const mongoose = require("mongoose");

// 🗣 History of club access: who gave / moved / removed it, and WHY.
// The manager / admin reads this ("why did the club trainer remove Asha?").
const clubAccessLogSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    userName: { type: String, default: "" },
    language: { type: String, default: "English" },
    stage: { type: String, default: "" }, // club stage (stage1 … stage5)
    fromStage: { type: String, default: "" }, // moved: the old club stage
    action: { type: String, enum: ["given", "moved", "removed"], required: true },
    reason: { type: String, default: "" },
    byId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    byName: { type: String, default: "" },
    byRole: { type: String, default: "" }, // teacher | manager | admin
    byClubTrainer: { type: Boolean, default: false },
    at: { type: Date, default: Date.now },
  },
  { timestamps: false }
);

clubAccessLogSchema.index({ language: 1, stage: 1, at: -1 });
clubAccessLogSchema.index({ userId: 1, at: -1 });

module.exports = mongoose.models.ClubAccessLog || mongoose.model("ClubAccessLog", clubAccessLogSchema);
