const mongoose = require("mongoose");

const accessShape = {
  stage1: { type: Boolean, default: false },
  stage2: { type: Boolean, default: false },
  stage3: { type: Boolean, default: false },
  stage4: { type: Boolean, default: false },
  stage5: { type: Boolean, default: false },
  stage6: { type: Boolean, default: false },
  stage7: { type: Boolean, default: false },
};

// Per-stage class timing, e.g. stage1: "05:30 AM - 07:00 AM" ("" = use default batchTime)
const batchShape = {
  stage1: { type: String, default: "" },
  stage2: { type: String, default: "" },
  stage3: { type: String, default: "" },
  stage4: { type: String, default: "" },
  stage5: { type: String, default: "" },
  stage6: { type: String, default: "" },
  stage7: { type: String, default: "" },
};

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    // 👥 same phone may have 1 student + 1 staff account → unique per (phone, role), see index below
    phone: { type: String, required: true, trim: true }, // 10 digits (login)
    countryCode: { type: String, default: "91" }, // 🌍 "91", "971", "1" … (where the OTP SMS goes)
    phoneNational: { type: String, default: "" }, // number as typed in that country (no leading 0)
    password: { type: String, required: true },
    mode: { type: String, enum: ["online", "offline"], required: true },
    // 🔁 Temporary mode change (admin: "online for 2 days"). modeBase = the student's
    // normal mode, modeTempUntil = when it goes back by itself. Both empty = normal.
    modeBase: { type: String, enum: ["", "online", "offline"], default: "" },
    modeTempUntil: { type: Date, default: null },
    // 👤 ONE-BY-ONE (1:1) student: private online class with one trainer at his own time
    //    (materials, tests, attendance = same as his stage). See utils/oneToOne.js
    oneToOne: {
      on: { type: Boolean, default: false },
      language: { type: String, enum: ["English", "Hindi"], default: "English" },
      trainerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      trainerName: { type: String, default: "" },
      start: { type: String, default: "" }, // "05:30"
      end: { type: String, default: "" }, // "07:00"
    },
    // 🔁 TRAINER WITH TWO SHIFTS (same stage): before 12:00 noon in `morning` mode,
    // after 12:00 in the other mode. The server switches mode + section by itself
    // (utils/trainerShift.js). section = online stream letter (A=E1, B=E2, C=E3 …).
    twoShift: {
      on: { type: Boolean, default: false },
      morning: { type: String, enum: ["online", "offline"], default: "online" },
      section: { type: String, default: "" },
    },
    // 🚪 Dropout: admin marked that the student stopped coming (live class off, study material stays open)
    isDropout: { type: Boolean, default: false },
    // 🖼 profile photo (Cloudinary)
    photoUrl: { type: String, default: "" },
    photoPublicId: { type: String, default: "" },
    droppedAt: { type: Date, default: null },
    // 🎓 Course completed (finished Stage 7, or admin marked it): every stage's material open, no live class
    englishCompletedAt: { type: Date, default: null },
    hindiCompletedAt: { type: Date, default: null },

    onlineSection: { type: String, default: "None", trim: true },
    // Default class timing chosen at signup, e.g. "05:30 AM - 07:00 AM" (see utils/batches.js). "" = not chosen.
    batchTime: { type: String, default: "", trim: true },
    // Timing per enabled stage (a student can attend Stage 1 at 5:30 AM and Stage 2 at 3:30 PM)
    englishBatch: batchShape,
    hindiBatch: batchShape,
    language: { type: String, enum: ["English", "Hindi"], default: "English" },

    feeStatus: { type: String, enum: ["paid", "unpaid"], default: "unpaid" },
    lastFeePaymentDate: { type: Date, default: null },

    feePaymentScreenshot: { type: String, default: "" },
    feePaymentStatus: {
      type: String,
      enum: ["not_submitted", "pending_verification", "verified", "rejected", "partial"], // partial = part of the fee received
      default: "not_submitted",
    },
    feeSubmittedAt: { type: Date, default: null },
    // Which course this month's fee screenshot is for (student picks it when uploading)
    feeLanguage: { type: String, enum: ["", "English", "Hindi", "Both"], default: "" }, // Both = one payment for English + Hindi
    // 💰 PART PAYMENT this month (e.g. fee ₹2,700 → paid ₹1,500 → ₹1,200 left)
    feeAmountDue: { type: Number, default: 0 }, // total fee for this month (set by the manager)
    feeAmountPaid: { type: Number, default: 0 }, // received so far this month
    feePayments: {
      type: [
        {
          amount: { type: Number, default: 0 },
          language: { type: String, default: "" },
          screenshot: { type: String, default: "" },
          at: { type: Date, default: Date.now },
          byName: { type: String, default: "" },
          _id: false,
        },
      ],
      default: [],
    },
    // 🧾 screenshots WAITING for the manager (UPI limit: ₹2,000 + ₹700 → 2 screenshots at once, max 3)
    //    amount = what the student says is in that screenshot (the manager decides the final amount)
    feePending: {
      type: [
        {
          url: { type: String, default: "" },
          publicId: { type: String, default: "" },
          amount: { type: Number, default: 0 },
          language: { type: String, default: "" },
          at: { type: Date, default: Date.now },
          _id: false,
        },
      ],
      default: [],
    },
    feeScreenshotPublicId: { type: String, default: "" }, // Cloudinary id (so a wrong screenshot can be deleted)
    feeRejectReason: { type: String, default: "", maxlength: 300 }, // why the manager did not accept the screenshot (shown to the student)
    feeVerifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },

    sessionToken: { type: String, default: "" },

    // 🔔 phones of this user for push notifications (max 5, newest last)
    fcmTokens: { type: [String], default: [], select: true },

    // 🎓 CURRENT stage(s) → live class, attendance, tests, reminders
    englishAccess: accessShape,
    hindiAccess: accessShape,
    // ✅ FINISHED stages (after promotion / dropout) → study material only (see utils/stageAccess.js)
    englishDone: accessShape,
    hindiDone: accessShape,

    role: { type: String, enum: ["student", "teacher", "manager", "mentor", "admin", "accountant", "quality"], default: "student" }, // accountant / quality = office dashboards
    teacherStage: { type: String, default: "stage1" },
    teacherSection: { type: String, default: "None" },
  },
  { timestamps: true }
);

// ⚡ Login memory (utils/userCache): forget a user the moment they are changed
const userCache = require("../utils/userCache");
userSchema.post("save", (doc) => userCache.forget(doc && doc._id));
userSchema.post(["deleteOne", "findOneAndDelete"], { document: false, query: true }, function () {
  userCache.clearAll();
});
userSchema.post(["updateOne", "findOneAndUpdate", "replaceOne"], function () {
  const f = this.getFilter ? this.getFilter() : {};
  const id = f && f._id;
  if (id && (typeof id === "string" || typeof id.toHexString === "function")) userCache.forget(String(id));
  else userCache.clearAll(); // many users / unknown filter → forget everyone (safe)
});
userSchema.post(["updateMany", "deleteMany", "bulkWrite"], () => userCache.clearAll());

userSchema.index({ phone: 1, role: 1 }, { unique: true }); // 👥 one account of each kind (student / teacher / manager / admin) per number
userSchema.index({ role: 1, mode: 1 });
userSchema.index({ feePaymentStatus: 1 });
userSchema.index({ role: 1, onlineSection: 1 });
userSchema.index({ role: 1, batchTime: 1 });
userSchema.index({ modeTempUntil: 1 }, { sparse: true });
userSchema.index({ "oneToOne.trainerId": 1 }, { sparse: true }); // 👤 a 1:1 trainer's students

module.exports = mongoose.model("User", userSchema);