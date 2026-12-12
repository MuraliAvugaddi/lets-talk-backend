const mongoose = require("mongoose");

// =====================================================================
// 📅 ONE STUDENT'S FEE FOR ONE MONTH (kept forever)
// The user record only holds THIS month's fee (it is reset on the 1st).
// This keeps every month, so the manager can see:
//   Ayush → Oct ✅ ₹2,700 · Nov ✅ ₹2,700 · Dec 💰 ₹2,000 of ₹2,700
// Saved when a payment is approved / rejected / marked paid, and for every
// student on the 1st of the month (just before the reset).
// =====================================================================
const feeMonthSchema = new mongoose.Schema(
  {
    student: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    monthYear: { type: String, required: true }, // "12-2026"
    // paid | partial (part received) | pending (screenshot waiting) | rejected | not_paid | paused (dropout)
    status: { type: String, default: "not_paid" },
    amountDue: { type: Number, default: 0 },
    amountPaid: { type: Number, default: 0 },
    payments: {
      type: [
        {
          amount: { type: Number, default: 0 },
          language: { type: String, default: "" },
          screenshot: { type: String, default: "" },
          at: { type: Date, default: null },
          byName: { type: String, default: "" },
          _id: false,
        },
      ],
      default: [],
    },
    screenshot: { type: String, default: "" }, // last screenshot of the month (also when not approved)
    // class in that month (for the month report: stage / stream / online-offline)
    name: { type: String, default: "" },
    phone: { type: String, default: "" },
    mode: { type: String, default: "online" },
    englishStages: { type: [Number], default: [] },
    hindiStages: { type: [Number], default: [] },
    stream: { type: String, default: "" },
  },
  { timestamps: true }
);

feeMonthSchema.index({ student: 1, monthYear: 1 }, { unique: true });
feeMonthSchema.index({ monthYear: 1, status: 1 });

module.exports = mongoose.models.FeeMonth || mongoose.model("FeeMonth", feeMonthSchema);
