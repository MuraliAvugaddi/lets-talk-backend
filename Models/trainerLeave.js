// =====================================================
// 🕐 TRAINER PERMISSIONS (a few hours out) + 🌴 LEAVES
//
// permission: Raju asks "I need 1 hour at 5:00 PM — bank work" in the trainer app
//   requested → manager approves → manager taps "Out" (5:00 PM)
//   → manager taps "Back" (6:20 PM) → done, minutes = 80
// leave: the manager enters it (one row per day; half = morning / afternoon)
// Monthly report = sum of permission minutes + leave days.
// =====================================================
const mongoose = require("mongoose");

const trainerLeaveSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    kind: { type: String, enum: ["permission", "leave"], required: true },
    date: { type: String, required: true }, // "DD-MM-YYYY" (India time)
    month: { type: String, required: true }, // "YYYY-MM" for the monthly report
    reason: { type: String, default: "", maxlength: 300 },
    status: {
      type: String,
      enum: ["requested", "approved", "out", "done", "rejected", "cancelled"],
      default: "requested",
    },
    // permission
    fromTime: { type: String, default: "" }, // the time the trainer asked for, "17:00"
    hours: { type: Number, default: 0 }, // how long they think (asked)
    outAt: { type: Date, default: null }, // manager: logged out
    backAt: { type: Date, default: null }, // manager: logged in again
    minutes: { type: Number, default: 0 }, // backAt − outAt
    // leave
    days: { type: Number, default: 0 }, // 1 = full day, 0.5 = half day
    half: { type: String, enum: ["", "morning", "afternoon"], default: "" },
    note: { type: String, default: "" }, // manager's note (e.g. why rejected)
    byName: { type: String, default: "" }, // manager who last changed it (e.g. logged out / in)
    createdByName: { type: String, default: "" }, // who made it: the manager (leave / "Give permission") or the trainer (asked in the app)
    createdByRole: { type: String, default: "" }, // "trainer" | "manager"
    approvedByName: { type: String, default: "" }, // manager who said yes
  },
  { timestamps: true }
);

trainerLeaveSchema.index({ month: 1, userId: 1 });
trainerLeaveSchema.index({ status: 1, kind: 1 });
trainerLeaveSchema.index({ userId: 1, date: 1, kind: 1 });

module.exports = mongoose.models.TrainerLeave || mongoose.model("TrainerLeave", trainerLeaveSchema);
