const mongoose = require("mongoose");

// =====================================================
// 🗂️ OFFICE STAFF ATTENDANCE  (owner / manager / accountant / quality check)
// TWO rows per person per day: 🌅 morning (by 5:30 AM) + 🌇 afternoon (by 3:30 PM).
// They tap "Mark attendance" in the admin panel — no location check.
// Before the shift start (+ grace) = Present, after = Late.
// =====================================================
const staffAttendanceSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    name: { type: String, default: "" },
    role: { type: String, default: "" },
    date: { type: String, required: true }, // "DD-MM-YYYY" (IST)
    shift: { type: String, enum: ["morning", "afternoon"], default: "morning" }, // before / after 12:00 noon
    month: { type: String, required: true }, // "YYYY-MM" (for the month list)
    markedAt: { type: Date, default: Date.now },
    status: { type: String, enum: ["Present", "Late"], default: "Present" },
    lateByMinutes: { type: Number, default: 0 },
    startTime: { type: String, default: "" }, // shift start that day, e.g. "05:30"
  },
  { timestamps: true }
);

staffAttendanceSchema.index({ userId: 1, date: 1, shift: 1 }, { unique: true }); // one mark per shift
staffAttendanceSchema.index({ date: 1 });
staffAttendanceSchema.index({ userId: 1, month: 1 });

module.exports = mongoose.models.StaffAttendance || mongoose.model("StaffAttendance", staffAttendanceSchema);
