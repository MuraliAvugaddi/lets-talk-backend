const mongoose = require("mongoose");

// =====================================================
// 🗣 CLUB ATTENDANCE — separate from class attendance
//   One row per student / club / day. No batch timing: joining at any time
//   counts. Minutes are counted while the student is in the club room.
// =====================================================
const clubAttendanceSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    userName: { type: String, default: "" },
    userPhone: { type: String, default: "" },
    userMode: { type: String, default: "online" }, // the student's own mode (online / offline)
    section: { type: String, default: "" }, // the student's own section (English online)
    language: { type: String, enum: ["English", "Hindi"], required: true },
    stage: { type: String, required: true }, // "stage3"
    date: { type: String, required: true }, // "DD-MM-YYYY" (IST)

    firstJoinAt: { type: Date },
    joinTime: { type: Date, default: null }, // start of the open segment (null = not in the club now)
    lastActiveTime: { type: Date },
    leaveTime: { type: Date },
    secondsSpent: { type: Number, default: 0 },
    totalMinutesSpent: { type: Number, default: 0 },
    joinCount: { type: Number, default: 0 },
    sessions: [{ _id: false, in: { type: Date }, out: { type: Date, default: null } }],
  },
  { timestamps: true }
);

clubAttendanceSchema.index({ userId: 1, language: 1, stage: 1, date: 1 }, { unique: true });
clubAttendanceSchema.index({ date: 1, language: 1, stage: 1 });

module.exports = mongoose.models.ClubAttendance || mongoose.model("ClubAttendance", clubAttendanceSchema);
