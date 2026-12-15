const mongoose = require("mongoose");

// 📝 PROMOTION REQUEST — end of the month the trainer decides for each student:
//   promote  → go to the next stage (admin picks the stream there)
//   stay     → stay back in the same stage one more month
//   dropout  → stop the course (trainer writes the reason)
//   talk     → "need to talk" — the manager calls the student / parents
// Nothing changes for the student until the admin approves.
const noteSchema = new mongoose.Schema(
  {
    text: { type: String, required: true, trim: true },
    byName: { type: String, default: "" },
    at: { type: Date, default: Date.now },
  },
  { _id: true }
);

const promotionRequestSchema = new mongoose.Schema(
  {
    // who sent it
    trainerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    trainerName: { type: String, default: "" },
    language: { type: String, enum: ["English", "Hindi"], required: true },
    classStage: { type: String, required: true }, // the trainer's class (Hindi level host, e.g. stage1)
    classSection: { type: String, default: "None" }, // trainer's stream (A…E) — "None" for Hindi / offline
    month: { type: String, required: true }, // "2026-12"

    // the student
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    studentName: { type: String, default: "" },
    stage: { type: String, required: true }, // the student's OWN stage (Hindi Stage 2 in a Stage 1 class)
    mode: { type: String, default: "" },
    section: { type: String, default: "None" },
    batchTime: { type: String, default: "" },

    decision: { type: String, enum: ["promote", "stay", "dropout", "talk"], required: true },
    reason: { type: String, default: "", trim: true }, // dropout reason (required for dropout)
    note: { type: String, default: "", trim: true }, // optional trainer note

    status: { type: String, enum: ["pending", "approved", "rejected"], default: "pending", index: true },
    finalDecision: { type: String, default: "" }, // what the admin actually did (may differ after a talk)
    toStage: { type: String, default: "" },
    toSection: { type: String, default: "" },
    adminNote: { type: String, default: "" },
    decidedByName: { type: String, default: "" },
    decidedAt: { type: Date, default: null },

    // 📞 "need to talk" call notes from the manager
    talkNotes: { type: [noteSchema], default: [] },
  },
  { timestamps: true }
);

// one open request per student per course stage (trainer can change it until the admin decides)
promotionRequestSchema.index({ userId: 1, language: 1, stage: 1, status: 1 });
promotionRequestSchema.index({ status: 1, decision: 1, createdAt: -1 });

module.exports = mongoose.models.PromotionRequest || mongoose.model("PromotionRequest", promotionRequestSchema);
