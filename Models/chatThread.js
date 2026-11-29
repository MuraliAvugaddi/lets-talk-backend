const mongoose = require("mongoose");

// 💬 STAGE CHAT — one chat per student per language + stage
//   Student ↔ their class trainer. The trainer can send it to the manager.
//   The manager sees every chat and can reply (student + trainer see it) or
//   write a note only the trainer sees (e.g. "I called him, solved").
//   Promoted to the next stage → this chat becomes read-only, a new one starts.
const chatThreadSchema = new mongoose.Schema(
  {
    student: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    studentName: { type: String, default: "" },
    language: { type: String, enum: ["English", "Hindi"], required: true },
    stage: { type: String, required: true }, // stage1 … stage7
    // student's class when they last wrote (decides which trainer sees it)
    mode: { type: String, enum: ["online", "offline"], default: "online" },
    section: { type: String, default: "" },
    batchTime: { type: String, default: "" },

    // open → with_manager (trainer sent it) → solved (staff only, student never sees this)
    status: { type: String, enum: ["open", "with_manager", "solved"], default: "open" },
    escalatedByName: { type: String, default: "" },
    escalatedAt: { type: Date, default: null },
    solvedByName: { type: String, default: "" },
    solvedAt: { type: Date, default: null },

    lastMessageAt: { type: Date, default: null }, // null = nothing written yet (not listed for staff)
    lastText: { type: String, default: "" }, // preview for the lists (never an internal note)
    lastFrom: { type: String, default: "" }, // student | teacher | manager | admin

    // unread counters per side (reset when that side opens the chat)
    unreadStudent: { type: Number, default: 0 },
    unreadTrainer: { type: Number, default: 0 },
    unreadManager: { type: Number, default: 0 },
  },
  { timestamps: true }
);

chatThreadSchema.index({ student: 1, language: 1, stage: 1 }, { unique: true });
chatThreadSchema.index({ language: 1, stage: 1, mode: 1, lastMessageAt: -1 });
chatThreadSchema.index({ status: 1, lastMessageAt: -1 });

module.exports = mongoose.models.ChatThread || mongoose.model("ChatThread", chatThreadSchema);
