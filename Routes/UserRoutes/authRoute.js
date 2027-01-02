const express = require("express");
const router = express.Router();
const { idempotent } = require("../../middleware/idempotency"); // 🔁 double tap = one action
const { listHolidays, addHolidays, removeHoliday } = require("../../Controllers/UserContollers/holidayController");
const { getAppVersion, setAppVersion } = require("../../Controllers/UserContollers/appVersionController");

const {
  registerUser,
  loginUser,
  verifyStaffLoginOtp,
  resendStaffLoginOtp,
  resetPassword,
  getUserProfile,
  getAllUsers,
  getStudentById,
  updateUserAccess,
  deleteUser,
  getUsersByStage,
  updateStudentStatus,
  getAllTeachersFiltered,
  getBatches,
  updateMyBatchTime,
  savePushToken,
  removePushToken,
} = require("../../Controllers/UserContollers/authController");

const {
  setNotification,
  deleteNotification,
  getNotification,
} = require("../../Controllers/UserContollers/notificationController");

const {
  markAttendance,
  joinOnlineClass,
  syncOnlineClass,
  leaveOnlineClass,
  getAttendanceSheet,
  getTrainerClassroomRoster,
  getMyAttendance,
  autoMarkAbsent,
  getTrainerAttendance,
  getBatchVisitors,
  getBatchSummary,
} = require("../../Controllers/UserContollers/attendanceController");

const {
  submitFeedback,
  getAllFeedbacks,
  deleteFeedback,
} = require("../../Controllers/UserContollers/feedbackController");

const { getAttendanceReport } = require("../../Controllers/UserContollers/reportController");
const { getLeaderboard, getRatingLeaderboard } = require("../../Controllers/UserContollers/leaderboardController");
const { getBestStudents } = require("../../Controllers/UserContollers/bestStudentController");
const { getClassLoad } = require("../../Controllers/UserContollers/classLoadController");
const { changeMode, endTempMode, listModeChanges } = require("../../Controllers/UserContollers/modeChangeController");
const multer = require("multer");
const {
  updateMyProfile,
  uploadMyPhoto,
  removeMyPhoto,
  changeMyPhone,
  updateStaff,
} = require("../../Controllers/UserContollers/profileController");
const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const ok =
      /^image\/(jpeg|jpg|png|webp|heic|heif)$/i.test(String(file.mimetype || "")) ||
      /\.(jpe?g|png|webp|heic|heif)$/i.test(file.originalname || "");
    if (ok) return cb(null, true);
    const err = new Error("Only photos (JPG, PNG, WEBP, HEIC) are allowed");
    err.status = 400;
    cb(err);
  },
});
const takePhoto = (req, res, next) =>
  photoUpload.single("photo")(req, res, (err) => {
    if (!err) return next();
    if (err.code === "LIMIT_FILE_SIZE") return res.status(400).json({ message: "Photo is too large (max 5 MB)" });
    return res.status(err.status || 400).json({ message: err.message || "Upload error" });
  });
const {
  markDropout,
  rejoinDropout,
  addDropoutNote,
  listDropouts,
  dropoutDetail,
} = require("../../Controllers/UserContollers/dropoutController");
const { promoteCandidates, promoteStudents } = require("../../Controllers/UserContollers/promotionController");
const { listMyAlerts, markAlertsRead } = require("../../Controllers/UserContollers/trainerAlertController");

const { auth, requireAuth } = require("../../middleware/authMiddleware");
const { loginLimiter, resetLimiter, registerLimiter, otpLimiter, otpVerifyLimiter, phoneCheckLimiter } = require("../../middleware/rateLimit");
const { sendOtp, verifyOtp, checkPhone } = require("../../Controllers/UserContollers/otpController");

// requireAuth  = token always required
// auth         = token required once ENFORCE_AUTH=true (transition mode before that)
const ADMIN = ["manager", "admin"];
const STAFF = ["teacher", "manager", "admin"];

// ==============================
//        AUTH
// ==============================
// 🔐 Phone OTP by SMS (MSG91) — signup + forgot password
router.post("/otp/check-phone", phoneCheckLimiter, checkPhone); // sign-up step 1: "you already have an account"
router.post("/otp/send", otpLimiter, sendOtp);
router.post("/otp/verify", otpVerifyLimiter, verifyOtp);
router.post("/register", registerLimiter, registerUser); // staff roles need an admin token (checked inside)
router.post("/login", loginLimiter, loginUser);
router.post("/login/otp", otpVerifyLimiter, verifyStaffLoginOtp); // 🔐 trainer / admin: step 2
router.post("/login/otp/resend", otpLimiter, resendStaffLoginOtp);
router.post("/reset-password", resetLimiter, resetPassword); // needs Firebase OTP idToken
router.get("/profile", requireAuth(), getUserProfile);
// 👤 edit own profile (name, photo, phone with OTP). Online/offline is admin-only.
router.put("/user/profile", requireAuth(), updateMyProfile);
router.post("/user/profile-photo", requireAuth(), takePhoto, uploadMyPhoto);
router.delete("/user/profile-photo", requireAuth(), removeMyPhoto);
router.post("/user/change-phone", requireAuth(), changeMyPhone);
router.post("/user/push-token", requireAuth(), savePushToken); // 🔔
router.delete("/user/push-token", requireAuth(), removePushToken);

// ==============================
//        BATCH TIMINGS
// ==============================
router.get("/batches", getBatches);
router.put("/user/batch-time", requireAuth("student"), updateMyBatchTime);

// ==============================
//        USERS (admin)
// ==============================
router.get("/users", requireAuth(...ADMIN), getAllUsers);
router.get("/admin/all-students", requireAuth(...ADMIN, "accountant"), getAllUsers); // 💰 accountant: fee lists
router.get("/admin/student/:id", requireAuth(...ADMIN), getStudentById); // one student (live Student Control screen)
router.put("/update-access", requireAuth(...ADMIN), updateUserAccess);
router.put("/admin/update-student-status", requireAuth(...ADMIN, "accountant"), updateStudentStatus); // 💰 accountant: fee status only
// 🔁 online ↔ offline for 1 day / 2 days / 1 week / permanent
router.post("/admin/change-mode", requireAuth(...ADMIN), changeMode);
router.post("/admin/change-mode/end", requireAuth(...ADMIN), endTempMode);
router.get("/admin/mode-changes", requireAuth(...ADMIN), listModeChanges);
// 🚪 dropouts: mark (live class off, material stays open) → principal sees reason, fees, attendance → call → rejoin
router.post("/admin/dropout", requireAuth(...ADMIN), markDropout);
router.post("/admin/dropout/rejoin", requireAuth(...ADMIN), rejoinDropout);
router.post("/admin/dropout/note", requireAuth(...ADMIN), addDropoutNote);
router.get("/admin/dropouts", requireAuth(...ADMIN), listDropouts);
router.get("/admin/dropout", requireAuth(...ADMIN), dropoutDetail);
// 🎓 promote: old stage → finished (material only), next stage → current (live class)
router.get("/admin/promote/candidates", requireAuth(...ADMIN), promoteCandidates);
router.post("/admin/promote", requireAuth(...ADMIN), promoteStudents);
// 📝 trainer → "Promote / Stay back / Dropout / Need to talk" → admin approves (stream chosen by admin)
const promoReq = require("../../Controllers/UserContollers/promotionRequestController");
router.get("/trainer/promotions/students", requireAuth("teacher"), promoReq.myStudents);
router.post("/trainer/promotions", requireAuth("teacher"), promoReq.submit);
router.get("/admin/promotion-requests", requireAuth(...ADMIN), promoReq.listRequests);
router.get("/admin/promotion-requests/stream-load", requireAuth(...ADMIN), promoReq.streamLoad);
router.post("/admin/promotion-requests/decide", requireAuth(...ADMIN), promoReq.decide);
router.post("/admin/promotion-requests/note", requireAuth(...ADMIN), promoReq.addNote);
// 🎓 course completed: list + Student Control button
const courseDone = require("../../Controllers/UserContollers/courseCompletedController");
router.get("/admin/course-completed", requireAuth(...ADMIN), courseDone.listCompleted);
router.post("/admin/course-complete", requireAuth(...ADMIN), courseDone.markCompleted);
// 📉 trainer-wise student attendance (present / absent % per trainer class) + push to trainer
const trainerAtt = require("../../Controllers/UserContollers/trainerAttendanceController");
router.get("/admin/trainer-attendance", requireAuth(...ADMIN), trainerAtt.overview);
router.post("/admin/trainer-attendance/notify", requireAuth(...ADMIN), trainerAtt.notifyTrainer);
router.get("/admin/trainer-attendance/:trainerId", requireAuth(...ADMIN), trainerAtt.trainerDetail);
// 📚 open Stage 1 … (current − 1) study material for old students
const materialAccess = require("../../Controllers/UserContollers/materialAccessController");
router.get("/admin/material-access/preview", requireAuth(...ADMIN), materialAccess.preview);
router.post("/admin/material-access/open-earlier", requireAuth(...ADMIN), materialAccess.openEarlier);
router.post("/admin/material-access/set", requireAuth(...ADMIN), materialAccess.setStage); // one stage ON / OFF
// 🗂️ office staff (owner / manager / accountant / quality) mark their own attendance — no location
// 📝 admissions (people who called / came to ask) + 📜 student journey
const admission = require("../../Controllers/UserContollers/admissionController");
router.get("/admin/admissions/report", requireAuth(...ADMIN), admission.report);
router.get("/admin/admissions/check", requireAuth(...ADMIN), admission.check); // 🔍 phone already a student?
router.get("/admin/admissions", requireAuth(...ADMIN), admission.list);
router.post("/admin/admissions", requireAuth(...ADMIN), idempotent(), admission.create);
router.put("/admin/admissions/:id", requireAuth(...ADMIN), admission.update);
router.post("/admin/admissions/:id/note", requireAuth(...ADMIN), admission.addNote);
router.delete("/admin/admissions/:id", requireAuth(...ADMIN), admission.remove);
router.get("/admin/students/:id/journey", requireAuth(...ADMIN), admission.journey);

// 👤 one-by-one (1:1) classes
const oneToOne = require("../../Controllers/UserContollers/oneToOneController");
router.get("/admin/one-to-one", requireAuth(...ADMIN), oneToOne.overview);
router.get("/admin/one-to-one/search", requireAuth(...ADMIN), oneToOne.search);
router.put("/admin/one-to-one/student/:id", requireAuth(...ADMIN), oneToOne.assign);
router.delete("/admin/one-to-one/student/:id", requireAuth(...ADMIN), oneToOne.unassign);
router.get("/trainer/one-to-one", requireAuth("teacher"), oneToOne.mine);

// 🕐 trainer permissions (hours out) + 🌴 leaves
const leave = require("../../Controllers/UserContollers/trainerLeaveController");
router.post("/trainer/permissions", requireAuth("teacher"), leave.requestPermission);
router.get("/trainer/permissions", requireAuth("teacher"), leave.mine);
router.post("/trainer/permissions/:id/cancel", requireAuth("teacher"), leave.cancelMine);
router.get("/admin/permissions/live", requireAuth(...ADMIN), leave.live);
router.get("/admin/permissions/report", requireAuth(...ADMIN), leave.report);
router.get("/admin/permissions/trainer/:id", requireAuth(...ADMIN), leave.trainerRange); // 🧑‍🏫 one trainer, 1–12 months
router.post("/admin/permissions/give", requireAuth(...ADMIN), leave.give);
router.post("/admin/permissions/:id/approve", requireAuth(...ADMIN), leave.approve);
router.post("/admin/permissions/:id/reject", requireAuth(...ADMIN), leave.reject);
router.post("/admin/permissions/:id/out", requireAuth(...ADMIN), leave.markOut);
router.post("/admin/permissions/:id/back", requireAuth(...ADMIN), leave.markBack);
router.delete("/admin/permissions/:id", requireAuth(...ADMIN), leave.remove);
router.post("/admin/leaves", requireAuth(...ADMIN), leave.addLeave);

const staffAtt = require("../../Controllers/UserContollers/staffAttendanceController");
router.post("/staff/attendance/mark", requireAuth(...ADMIN, "accountant", "quality"), staffAtt.markMine);
router.get("/staff/attendance/me", requireAuth(...ADMIN, "accountant", "quality"), staffAtt.mine);
router.get("/staff/attendance/month", requireAuth(...ADMIN), staffAtt.teamMonth); // whole office, one month
router.get("/staff/attendance", requireAuth(...ADMIN), staffAtt.team);
router.put("/staff/attendance/settings", requireAuth(...ADMIN), staffAtt.saveSettings);

// 👋 trainer bell: "new student in your class"
router.get("/trainer/alerts", requireAuth(...STAFF), listMyAlerts);
router.post("/trainer/alerts/read", requireAuth(...STAFF), markAlertsRead);
router.delete("/users/:id", requireAuth(), deleteUser); // students: self only (checked inside)
router.get("/admin/users-by-stage", requireAuth(...STAFF), getUsersByStage);
router.get("/admin/teachers", requireAuth(...ADMIN), getAllTeachersFiltered);
router.get("/admin/home", requireAuth(...ADMIN), require("../../Controllers/UserContollers/adminHomeController").getHome); // 🏠 dashboard (one call)
router.get("/admin/badges", requireAuth(...ADMIN, "accountant", "quality"), require("../../Controllers/UserContollers/adminBadgeController").getBadges); // 🔴 menu counts
router.put("/admin/staff/:id", requireAuth(...ADMIN), updateStaff); // ✏️ edit trainer / manager
router.get("/admin/class-load", requireAuth(...ADMIN), getClassLoad); // students per stage / section / timing

// ==============================
//        NOTIFICATIONS
// ==============================
router.post("/admin/notification", requireAuth(...ADMIN), setNotification);
router.delete("/admin/notification", requireAuth(...ADMIN), deleteNotification);
router.get("/admin/notification", getNotification);
router.get("/user/notification", getNotification);

// ==============================
//        ATTENDANCE
// ==============================
router.post("/user/mark-attendance", auth(), markAttendance);
router.post("/user/join-online-class", auth(), joinOnlineClass);
router.post("/user/sync-online-class", auth(), syncOnlineClass);
router.post("/user/leave-online-class", auth(), leaveOnlineClass);
router.get("/user/my-attendance", auth(), getMyAttendance);

router.get("/admin/trainer-roster", requireAuth(...STAFF), getTrainerClassroomRoster);
router.get("/admin/attendance", requireAuth(...STAFF), getAttendanceSheet);
router.get("/admin/batch-visitors", requireAuth(...STAFF), getBatchVisitors); // joined outside own batch
router.get("/admin/batch-summary", requireAuth(...STAFF), getBatchSummary); // per-timing present/late/absent/other
router.post("/admin/auto-absent", requireAuth("admin"), autoMarkAbsent);
router.get("/admin/trainer-attendance", requireAuth(...STAFF), getTrainerAttendance); // morning + afternoon per trainer

// ==============================
//        🏖 HOLIDAYS
// ==============================
router.get("/admin/holidays", auth(), listHolidays); // apps may show "Tomorrow: Dasara holiday"
router.post("/admin/holidays", requireAuth(...ADMIN), addHolidays);
router.delete("/admin/holidays/:id", requireAuth(...ADMIN), removeHoliday);
// ==============================
//        📲 APP UPDATE MESSAGE
// ==============================
router.get("/app-version", getAppVersion);
router.put("/admin/app-version", requireAuth(...ADMIN), setAppVersion);

router.get("/attendance-rules", (req, res) => res.status(200).json(require("../../utils/attendanceRules").rulesSummary()));

// Monthly calendar + yearly graph. Admin/manager: any ?userId=. Others: own report only.
router.get("/attendance-report", requireAuth(), getAttendanceReport);

// Best trainer / best student of the month or year (everyone logged in; phones only for admins)
router.get("/leaderboard", requireAuth(), getLeaderboard);
router.get("/leaderboard/ratings", requireAuth(), getRatingLeaderboard); // ⭐ top rated (practice stars)
router.get("/leaderboard/best-students", requireAuth(), getBestStudents); // 🏆 best student per class + per language

// ==============================
//        FEEDBACK
// ==============================
router.post("/user/feedback", auth(), submitFeedback);
router.get("/admin/feedbacks", requireAuth(...ADMIN), getAllFeedbacks);
router.delete("/admin/feedbacks/:id", requireAuth(...ADMIN), deleteFeedback);

module.exports = router;