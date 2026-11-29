const mongoose = require("mongoose");

// 💬 one message in a stage chat
//   internal = true → only trainer + manager / admin see it (student never does)
//   kind: text | escalated (trainer → manager) | solved | reopened
const chatMessageSchema = new mongoose.Schema(
  {
    thread: { type: mongoose.Schema.Types.ObjectId, ref: "ChatThread", required: true },
    role: { type: String, enum: ["student", "teacher", "manager", "admin", "system"], required: true },
    by: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    byName: { type: String, default: "" },
    text: { type: String, default: "", maxlength: 1500 },
    internal: { type: Boolean, default: false },
    kind: { type: String, enum: ["text", "escalated", "solved", "reopened"], default: "text" },
    at: { type: Date, default: Date.now },
  },
  { timestamps: false }
);

chatMessageSchema.index({ thread: 1, at: -1 });

module.exports = mongoose.models.ChatMessage || mongoose.model("ChatMessage", chatMessageSchema);
