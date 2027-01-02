const express = require("express");
const router = express.Router();
const { idempotent } = require("../../middleware/idempotency"); // 🔁 double tap = one action
const multer = require("multer");
const {
  uploadFeeScreenshot,
  deleteMyFeeScreenshot,
  getMyFeeStatus,
  verifyFeePayment,
  getPendingFeeSubmissions,
  getAllFeeHistory,
  getFeeOverview,
  sendFeeMessage,
  getStudentFeeMonths,
  removeFeePayment,
  getFeeHistoryMonth,
} = require("../../Controllers/UserContollers/feeController");
const {
  getPaymentInfo,
  getPaymentSettings,
  updatePaymentSettings,
  deletePaymentQr,
} = require("../../Controllers/UserContollers/paymentSettingsController");
const { auth, requireAuth } = require("../../middleware/authMiddleware");

// 💰 fee screens: admin, manager AND the accountant dashboard
const ADMIN = ["manager", "admin", "accountant"];
const IMAGE_EXT = /\.(jpe?g|png|webp|heic|heif)$/i;

// 5 MB, images only — a large upload can no longer crash the server.
// Phones often send the file as "application/octet-stream" (Flutter's default),
// so the file name extension is accepted too. (This was the "Failed to upload screenshot" bug.)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const type = String(file.mimetype || "");
    if (/^image\/(jpeg|jpg|png|webp|heic|heif)$/i.test(type) || IMAGE_EXT.test(file.originalname || "")) {
      return cb(null, true);
    }
    const err = new Error("Only image files (JPG, PNG, WEBP, HEIC) are allowed");
    err.status = 400;
    cb(err);
  },
});

// Friendly errors (shown to the student in the app)
const uploadScreenshot = (req, res, next) =>
  upload.single("screenshot")(req, res, (err) => {
    if (!err) return next();
    if (err.code === "LIMIT_FILE_SIZE") return res.status(400).json({ message: "Screenshot is too large (max 5 MB)." });
    return res.status(err.status || 400).json({ message: err.message || "Upload error" });
  });

// Student
router.post("/upload-fee-screenshot", auth(), idempotent(), uploadScreenshot, uploadFeeScreenshot);
router.get("/my-status", auth(), getMyFeeStatus);
router.delete("/my-screenshot", auth(), deleteMyFeeScreenshot);

// Admin
router.post("/verify-fee", requireAuth(...ADMIN), idempotent(), verifyFeePayment);
router.get("/pending-fees", requireAuth(...ADMIN), getPendingFeeSubmissions);
router.get("/history", requireAuth(...ADMIN), getAllFeeHistory);
router.get("/overview", requireAuth(...ADMIN), getFeeOverview); // 🧩 per stage + stream: uploaded / not yet
router.post("/message", requireAuth(...ADMIN), sendFeeMessage); // ✉️ "please upload again" …
router.get("/student/:id/months", requireAuth(...ADMIN), getStudentFeeMonths); // 📅 fee month by month
router.post("/remove-payment", requireAuth(...ADMIN), removeFeePayment); // 🗑 approved by mistake → remove
router.get("/history/month", requireAuth(...ADMIN), getFeeHistoryMonth); // 📅 screenshots of a past month

// 💳 Payment QR + UPI ID (separate for online / offline students)
const uploadQr = (req, res, next) =>
  upload.single("qr")(req, res, (err) => {
    if (!err) return next();
    if (err.code === "LIMIT_FILE_SIZE") return res.status(400).json({ message: "QR image is too large (max 5 MB)." });
    return res.status(err.status || 400).json({ message: err.message || "Upload error" });
  });
router.get("/payment-info", auth(), getPaymentInfo);
router.get("/payment-settings", requireAuth(...ADMIN), getPaymentSettings);
router.put("/payment-settings/:mode", requireAuth(...ADMIN), uploadQr, updatePaymentSettings);
router.delete("/payment-settings/:mode/qr", requireAuth(...ADMIN), deletePaymentQr);

module.exports = router;
