const mongoose = require("mongoose");

// =====================================================
// 🗂️ OFFICE STAFF ATTENDANCE  (owner / manager / accountant / quality check)
// One row per person per day. They tap "Mark attendance" in the admin panel —
// no location check. On time (office start + grace) = Present, after = Late.
// =====================================================
const staffAttendanceSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    name: { type: String, default: "" },
    role: { type: String, default: "" },
    date: { type: String, required: true }, // "DD-MM-YYYY" (IST)
    month: { type: String, required: true }, // "YYYY-MM" (for the month list)
    markedAt: { type: Date, default: Date.now },
    status: { type: String, enum: ["Present", "Late"], default: "Present" },
    lateByMinutes: { type: Number, default: 0 },
    startTime: { type: String, default: "" }, // office start that day, e.g. "09:30"
  },
  { timestamps: true }
);

staffAttendanceSchema.index({ userId: 1, date: 1 }, { unique: true });
staffAttendanceSchema.index({ date: 1 });
staffAttendanceSchema.index({ userId: 1, month: 1 });

module.exports = mongoose.models.StaffAttendance || mongoose.model("StaffAttendance", staffAttendanceSchema);
