const { isClubSection, CLUB_SECTION } = require("../../utils/club");
const bcrypt = require("bcryptjs");
const User = require("../../Models/users");
const FeeHistory = require("../../Models/feeHistory");
const { signToken, readBearer, resolveUser } = require("../../middleware/authMiddleware");
const { verifyPhoneIdToken, samePhone } = require("../../utils/firebaseAdmin"); // old app versions only
const { verifyOtpToken } = require("./otpController"); // 🔐 MSG91 OTP
const { monthKey } = require("../../utils/time");
const {
  BATCHES,
  STAGE_KEYS,
  normBatch,
  batchFieldFor,
  cleanBatchMap,
  emptyBatchMap,
  findBatchConflict,
} = require("../../utils/batches");
const {
  normStage,
  normLanguage,
  normMode,
  normSection,
  escapeRegex,
  isAll,
  isValidId,
  cleanAccessMap,
  emptyAccessMap,
  STAFF_ROLES,
  ADMIN_ROLES,
  OFFICE_ROLES,
} = require("../../utils/normalize");

const PUBLIC_FIELDS = "-password -sessionToken -fcmTokens";
const notify = require("../../utils/notify");
const trainerAlerts = require("../../utils/trainerAlerts"); // 👋 tell trainers about new students
const push = require("../../utils/push");
const stageAccess = require("../../utils/stageAccess");
const { sideOfRole, appSide, sideFilter, appPrefers, sameKindFilter } = require("../../utils/accountSide"); // 👥 student + trainer + manager + admin on one number

const cleanPhone = (phone) => String(phone || "").replace(/\D/g, "").slice(-10);

/** 🌍 login / reset: { countryCode, number } (new apps) or { phone } → 10-digit login phone */
const loginPhone = (body) => {
  if (body && body.countryCode) {
    const p = require("../../utils/phoneCountry").fromParts(body.countryCode, body.number || body.phone);
    if (p) return p.key;
  }
  return cleanPhone(body && body.phone);
};

// Old accounts may have the phone saved as typed ("+91...", "91...", "98765...")
const phoneCandidates = (raw) => {
  const last10 = cleanPhone(raw);
  return [...new Set([String(raw || "").trim(), last10, `+91${last10}`, `91${last10}`])].filter(Boolean);
};

const toPublicUser = (user) => ({
  _id: user._id,
  id: user._id,
  name: user.name,
  phone: user.phone,
  role: user.role || "student",
  mode: user.mode || "offline",
  language: user.language || "English",
  stage: user.teacherStage || "stage1",
  section: user.teacherSection || "None",
  onlineSection: user.onlineSection || "None",
  batchTime: user.batchTime || "",
  englishBatch: user.englishBatch,
  hindiBatch: user.hindiBatch,
  englishAccess: user.englishAccess,
  hindiAccess: user.hindiAccess,
  englishDone: user.englishDone,
  hindiDone: user.hindiDone,
  isDropout: !!user.isDropout,
  englishCompletedAt: user.englishCompletedAt || null, // 🎓 course completed → all material, no class
  hindiCompletedAt: user.hindiCompletedAt || null,
  feeStatus: user.feeStatus,
  modeBase: user.modeBase || "",
  modeTempUntil: user.modeTempUntil || null,
  twoShift: user.twoShift && user.twoShift.on ? user.twoShift : { on: false }, // 🔁 trainer two shifts
  oneToOne: user.oneToOne && user.oneToOne.on ? user.oneToOne : { on: false }, // 👤 1on1 student (trainer + time)
});

// Only admins should see "student_update" events, not all 2,000 phones
const notifyAdmins = (req, event, payload) => {
  if (req.io) req.io.to("admin_room").emit(event, payload);
};

// =====================================================
// 🛟 MISSED THE 1st? (server restarting at 00:00) → do the monthly reset now.
// Runs every hour, only on the 1st–3rd of a month, and only when last month was
// not archived yet (FeeHistory has no row for it) → it can never reset twice.
// =====================================================
const catchUpMonthlyReset = async (now = new Date()) => {
  const day = require("../../utils/time").istParts(now).day;
  if (day > 3) return false;
  const prev = monthKey(now, -1);
  const done = await FeeHistory.exists({ monthYear: prev });
  if (done) return false;
  console.log(`🛟 Monthly fee reset was missed for ${prev} → running it now`);
  await resetMonthlyFeesForNewMonth();
  return true;
};

// =====================================================
// MONTHLY FEE ARCHIVE & RESET (cron, 1st of month 00:00 IST)
// =====================================================
const resetMonthlyFeesForNewMonth = async () => {
  try {
    const prevMonthYear = monthKey(new Date(), -1);

    // dropouts pay no fees → not counted
    const [totalStudents, totalPaid, totalPartial] = await Promise.all([
      User.countDocuments({ role: "student", isDropout: { $ne: true } }),
      User.countDocuments({ role: "student", isDropout: { $ne: true }, feeStatus: "paid" }),
      User.countDocuments({ role: "student", isDropout: { $ne: true }, feeStatus: { $ne: "paid" }, feeAmountPaid: { $gt: 0 } }),
    ]);

    await FeeHistory.findOneAndUpdate(
      { monthYear: prevMonthYear },
      { totalStudents, totalPaid, totalPartial, totalUnpaid: totalStudents - totalPaid, archivedAt: new Date() },
      { upsert: true, returnDocument: "after" }
    );

    // 📅 keep every student's fee of the old month (the reset below clears it)
    try {
      const saved = await require("../../utils/feeMonth").archiveMonth(prevMonthYear);
      console.log(`📅 Fee history: ${saved} students saved for ${prevMonthYear}`);
    } catch (e) {
      console.error("❌ Fee history save failed (reset still runs):", e.message);
    }

    const result = await User.updateMany(
      { role: "student" },
      {
        $set: {
          feeStatus: "unpaid",
          feePaymentStatus: "not_submitted",
          feePaymentScreenshot: "",
          feeLanguage: "",
          feeAmountDue: 0,
          feeAmountPaid: 0,
          feePayments: [],
        },
      }
    );

    console.log(`✅ Monthly fee reset (${prevMonthYear} archived): ${result.modifiedCount} students set to unpaid.`);
  } catch (err) {
    console.error("❌ Error running monthly fee reset cron:", err);
  }
};

// =====================================================
// REGISTER
// Students sign up themselves. Staff accounts (teacher/manager/admin)
// can ONLY be created by a logged-in admin/manager.
// =====================================================
const registerUser = async (req, res) => {
  try {
    const { name, password, mode, onlineSection, language, role, teacherStage, teacherSection, batchTime } = req.body;
    // 🌍 new apps: countryCode + number typed → 10-digit login phone (see utils/phoneCountry.js)
    const intl = req.body.countryCode ? require("../../utils/phoneCountry").fromParts(req.body.countryCode, req.body.number || req.body.phone) : null;
    if (req.body.countryCode && !intl) {
      return res.status(400).json({ message: "Enter a valid mobile number for the selected country." });
    }
    const phone = intl ? intl.key : cleanPhone(req.body.phone);

    if (!name || !String(name).trim() || phone.length !== 10 || !password) {
      return res.status(400).json({ message: "Please provide name, a 10-digit phone number, and password." });
    }
    if (String(password).length < 6) {
      return res.status(400).json({ message: "Password must be at least 6 characters." });
    }

    // 🗂 accountant / quality = office dashboards in the admin panel
    const requestedRole =
      STAFF_ROLES.includes(role) || OFFICE_ROLES.includes(role) || role === "mentor" ? role : "student"; // 🧑‍🏫 mentor = like manager

    // 🔐 Students prove the phone number with the MSG91 OTP (otpToken from /api/otp/verify).
    // OTP_SIGNUP_REQUIRED=true on Render once the new app is in the stores
    // (until then, old app versions without an otpToken can still sign up).
    if (requestedRole === "student") {
      if (req.body.otpToken) {
        try {
          const verified = verifyOtpToken(req.body.otpToken, "signup");
          if (verified !== phone) {
            return res.status(403).json({ message: "This phone number was not verified. Please verify the OTP again." });
          }
        } catch (e) {
          return res.status(401).json({ message: "OTP verification expired. Please verify your phone again." });
        }
      } else if (process.env.OTP_SIGNUP_REQUIRED === "true") {
        return res.status(401).json({ message: "Please verify your phone number with the OTP. Update the app if you don't see it." });
      }
    }

    if (requestedRole !== "student") {
      const token = readBearer(req);
      const { user: creator } = token ? await resolveUser(token) : {};
      if (!creator || !(ADMIN_ROLES.includes(creator.role) || creator.role === "mentor")) { // 🧑‍🏫 mentor = like manager
        return res.status(403).json({ message: "Only an admin or manager can create staff accounts." });
      }
      if (requestedRole === "admin" && creator.role !== "admin") {
        return res.status(403).json({ message: "Only an admin can create another admin." });
      }
    }

    // 👥 one number may have a student + trainer + manager + admin account (one of each),
    //    e.g. the admin also makes a trainer account on his own number to test the trainer app
    const side = sideOfRole(requestedRole);
    const userExists = await User.findOne({ phone: { $in: phoneCandidates(phone) }, ...sameKindFilter(requestedRole) })
      .select("_id")
      .lean();
    if (userExists) {
      const kind = { teacher: "trainer", manager: "manager", mentor: "mentor", admin: "admin", accountant: "accountant", quality: "quality check" }[requestedRole];
      return res.status(400).json({
        message: side === "student"
          ? "A student account with this phone number already exists. Please log in."
          : `A ${kind} account with this phone number already exists.`,
      });
    }

    const hashedPassword = await bcrypt.hash(String(password), 10);

    const user = await User.create({
      name: String(name).trim(),
      phone,
      countryCode: intl ? intl.cc : "91",
      phoneNational: intl ? intl.number : phone,
      password: hashedPassword,
      mode:
        (isClubSection(teacherSection) || require("../../utils/oneToOne").isOneSection(teacherSection)) && requestedRole === "teacher"
          ? "online"
          : normMode(mode) || "online",
      onlineSection: normSection(onlineSection || "A"),
      language: normLanguage(language) || "English",
      role: requestedRole,
      teacherStage: normStage(teacherStage) || "stage1",
      teacherSection:
        requestedRole === "student"
          ? "None"
          : isClubSection(teacherSection)
            ? CLUB_SECTION
            : require("../../utils/oneToOne").isOneSection(teacherSection)
              ? require("../../utils/oneToOne").ONE_SECTION // 👤 1on1 trainer
              : normSection(teacherSection),
      batchTime: requestedRole === "student" ? normBatch(batchTime) || "" : "",
      englishAccess: emptyAccessMap(),
      hindiAccess: emptyAccessMap(),
      englishBatch: emptyBatchMap(),
      hindiBatch: emptyBatchMap(),
      feeStatus: "unpaid",
    });

    notifyAdmins(req, "student_update", { userId: String(user._id), by: req.user && String(req.user._id) === String(user._id) ? "student" : "admin", user: toPublicUser(user) });
    notifyAdmins(req, "new_user_registered", { userId: user._id });
    // 📝 the manager talked to this person before (admission) → link it to the new account
    require("./admissionController").linkUser(user);

    res.status(201).json({
      success: true,
      token: signToken(user),
      role: user.role,
      user: toPublicUser(user),
    });
  } catch (error) {
    if (error && error.code === 11000) {
      return res.status(400).json({ message: "This phone number already has this kind of account." });
    }
    console.error("Register Error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// =====================================================
// LOGIN
// =====================================================
// student app → student account, trainer / manager app → staff account.
// That account doesn't exist → the other one (same as before: trainers could open the student app).
// Old apps (no "app") → staff account first (student accounts on a trainer's number are new).
const pickLogin = (matching, side, prefers = ["teacher", "manager", "admin"]) => {
  if (!matching.length) return null;
  // one number, several staff accounts → trainer app = trainer account, admin panel = admin / manager
  const staffFirst = () => {
    for (const role of prefers) {
      const u = matching.find((a) => a.role === role);
      if (u) return u;
    }
    return null;
  };
  // 🔒 student app → only a student account; trainer/manager app → only a staff account
  if (side === "student") return matching.find((u) => sideOfRole(u.role) === "student") || null;
  if (side === "staff") return staffFirst();
  // old app versions (no "app" field) → staff first, like before
  // (🗂 accountant / quality accounts only open the NEW admin panel, never an old app)
  return staffFirst() || matching.find((u) => !OFFICE_ROLES.includes(u.role) && u.role !== "mentor") || null;
};

// =====================================================
// 🔐 STAFF 2-STEP LOGIN (trainer / manager / admin)
//   1) POST /api/login  { phone, password, app: "trainer", twoStep: true }
//      → { otpRequired: true, loginTicket, sentTo } (SMS sent to the account's phone)
//   2) POST /api/login/otp  { loginTicket, otp } → { token, user }   (same as a normal login)
//      POST /api/login/otp/resend { loginTicket } → new SMS (after 60 s)
// The ticket proves the password was right (10 min). Only numbers the admin added
// as staff can ever get a code — the code goes to THAT number only.
// =====================================================
const staffOtpRequired = () => String(process.env.STAFF_OTP_REQUIRED || "").toLowerCase() === "true";
const TICKET_MIN = 10;
const jwtLib = require("jsonwebtoken");
const { getJwtSecret } = require("../../middleware/authMiddleware");
const otpCtl = () => require("./otpController");

const signLoginTicket = (user) =>
  jwtLib.sign({ typ: "login2", uid: String(user._id) }, getJwtSecret(), { expiresIn: `${TICKET_MIN}m` });

const readLoginTicket = async (ticket) => {
  if (!ticket || typeof ticket !== "string") return null;
  try {
    const d = jwtLib.verify(ticket, getJwtSecret());
    if (d.typ !== "login2" || !d.uid) return null;
    const user = await User.findById(d.uid);
    return user && sideOfRole(user.role) === "staff" ? user : null;
  } catch (_) {
    return null;
  }
};

/** where the login code goes: the account's own phone (country saved on the account) */
const otpBodyFor = (user) => {
  const cc = String(user.countryCode || "").replace(/\D/g, "");
  const nat = String(user.phoneNational || "").replace(/\D/g, "");
  if (cc && cc !== "91" && nat) return { countryCode: cc, number: nat, purpose: "login" };
  return { phone: cleanPhone(user.phone), purpose: "login" };
};

/** run an OTP controller function from here and catch its answer */
const callOtp = (fn, body) =>
  new Promise((resolve) => {
    const out = { code: 200 };
    const r = {
      status: (c) => ((out.code = c), r),
      json: (b) => resolve({ code: out.code, body: b }),
    };
    Promise.resolve(fn({ body, _internal: true }, r)).catch(() => resolve({ code: 500, body: { message: "Server Error" } }));
  });

const startStaffOtp = async (req, res, user) => {
  const sent = await callOtp(otpCtl().sendOtp, otpBodyFor(user));
  const ticket = signLoginTicket(user);
  // code sent recently (pressed Login twice) → still go to the code screen
  if (sent.code === 429 && sent.body && sent.body.resendIn) {
    return res.status(200).json({
      success: true,
      otpRequired: true,
      loginTicket: ticket,
      message: sent.body.message,
      resendIn: sent.body.resendIn,
    });
  }
  if (sent.code !== 200) return res.status(sent.code).json(sent.body);
  res.status(200).json({
    success: true,
    otpRequired: true,
    loginTicket: ticket,
    message: sent.body.message, // "Code sent to +91 98******10"
    resendIn: sent.body.resendIn,
    expiresIn: sent.body.expiresIn,
    length: sent.body.length,
  });
};

// POST /api/login/otp  { loginTicket, otp }
const verifyStaffLoginOtp = async (req, res) => {
  try {
    const user = await readLoginTicket(req.body && req.body.loginTicket);
    if (!user) return res.status(401).json({ message: "Login expired. Please enter your phone and password again.", restart: true });
    const r = await callOtp(otpCtl().verifyOtp, { ...otpBodyFor(user), otp: req.body.otp });
    if (r.code !== 200) return res.status(r.code).json(r.body);
    res.status(200).json({
      success: true,
      token: signToken(user),
      role: user.role || "student",
      user: toPublicUser(user),
    });
  } catch (error) {
    console.error("Staff OTP Error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// POST /api/login/otp/resend  { loginTicket }
const resendStaffLoginOtp = async (req, res) => {
  try {
    const user = await readLoginTicket(req.body && req.body.loginTicket);
    if (!user) return res.status(401).json({ message: "Login expired. Please enter your phone and password again.", restart: true });
    const r = await callOtp(otpCtl().sendOtp, otpBodyFor(user));
    res.status(r.code).json(r.body);
  } catch (error) {
    console.error("Staff OTP resend Error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

const loginUser = async (req, res) => {
  try {
    const phone = loginPhone(req.body);
    const { password } = req.body;
    if (!phone || !password) {
      return res.status(400).json({ message: "Please provide phone and password" });
    }

    // 👥 one number can have a student AND a trainer account → pick the one for this app
    const accounts = await User.find({ phone: { $in: phoneCandidates(req.body.countryCode ? phone : req.body.phone) } });
    const matching = [];
    for (const a of accounts) {
      if (await bcrypt.compare(String(password), a.password)) matching.push(a);
    }
    const side = appSide(req);
    const user = pickLogin(matching, side, appPrefers(req));
    if (!user) {
      // right password, but the account belongs to the other app
      if (matching.length && side === "student") {
        return res.status(403).json({
          message: "This number is a trainer/staff account. Please use the Trainer app, or create a student account with this number.",
        });
      }
      if (matching.length && side === "staff") {
        return res.status(403).json({ message: "This number is a student account. Please use the Let's Speak student app." });
      }
      return res.status(401).json({ message: "Invalid phone number or password" });
    }

    // 🔐 TRAINER / MANAGER / ADMIN: password ✔ → OTP to the account's own phone → token.
    //    New trainer + admin apps send "twoStep": true. Old app versions still log in
    //    with the password only — until api.env has STAFF_OTP_REQUIRED=true (then they
    //    are asked to update the app).
    const isStaff = sideOfRole(user.role) === "staff";
    const wants2 = req.body.twoStep === true || req.body.twoStep === "true";
    if (isStaff && (wants2 || staffOtpRequired())) {
      if (!wants2) {
        return res.status(426).json({ message: "Please update the app to log in (OTP login is now required)." });
      }
      return startStaffOtp(req, res, user);
    }

    res.status(200).json({
      success: true,
      token: signToken(user),
      role: user.role || "student",
      user: toPublicUser(user),
    });
  } catch (error) {
    console.error("Login Error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// =====================================================
// RESET PASSWORD — requires the Firebase OTP ID token.
// Body: { phone, newPassword, idToken }
// =====================================================
const resetPassword = async (req, res) => {
  try {
    const { newPassword, idToken, otpToken } = req.body;
    const phone = loginPhone(req.body);

    if (!phone || !newPassword) {
      return res.status(400).json({ message: "Phone and new password are required" });
    }
    if (String(newPassword).length < 6) {
      return res.status(400).json({ message: "Password must be at least 6 characters." });
    }

    // 🔐 New app: MSG91 otpToken. Old app versions: Firebase idToken (until everyone updates).
    let verifiedPhone;
    try {
      verifiedPhone = otpToken ? verifyOtpToken(otpToken, "reset") : await verifyPhoneIdToken(idToken);
    } catch (e) {
      return res.status(401).json({
        message: "OTP verification expired. Please verify your phone number again.",
      });
    }
    if (!samePhone(verifiedPhone, phone)) {
      return res.status(403).json({ message: "Verified phone number does not match this account." });
    }

    // 👥 student + trainer on one number: student app → student account only, trainer app → staff only.
    //    Old app (no "app") → every account on this (OTP-verified) number.
    const side = appSide(req);
    const all = await User.find({ phone: { $in: phoneCandidates(req.body.countryCode ? phone : req.body.phone) } });
    let users = side ? all.filter((u) => sideOfRole(u.role) === side) : all;
    if (!users.length) users = all;
    if (!users.length) return res.status(404).json({ message: "User not found" });

    const hashed = await bcrypt.hash(String(newPassword), 10);
    for (const user of users) {
      user.password = hashed;
      user.sessionToken = ""; // invalidate single-device sessions if enabled later
      await user.save();
    }

    res.status(200).json({ message: "Password reset successfully" });
  } catch (error) {
    console.error("Reset Password Error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// =====================================================
// PROFILE
// =====================================================
const getUserProfile = async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select(PUBLIC_FIELDS);
    if (!user) return res.status(404).json({ message: "User not found" });
    res.status(200).json(user);
  } catch (error) {
    console.error("Get Profile Error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// =====================================================
// ADMIN: ONE STUDENT  GET /api/admin/student/:id
// Used by the Student Control screen to stay live (no refresh needed).
// =====================================================
const getStudentById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) return res.status(400).json({ message: "Valid id required" });
    const user = await User.findById(id).select(PUBLIC_FIELDS).lean();
    if (!user) return res.status(404).json({ message: "User not found" });
    res.set("Cache-Control", "no-store");
    res.status(200).json({ user: { ...user, id: user._id } });
  } catch (error) {
    console.error("Get Student Error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// =====================================================
// ADMIN: STUDENT LIST
// ?mode=online|offline|all  &page=1&limit=100 (optional — default returns all)
// =====================================================
const getAllUsers = async (req, res) => {
  try {
    const query = { role: "student" };
    // 🚪 dropouts live only in the Dropouts screen (add ?includeDropouts=true to see them here)
    if (String(req.query.includeDropouts) !== "true") query.isDropout = { $ne: true };
    const mode = normMode(req.query.mode);
    if (mode) query.mode = mode;

    const batch = normBatch(req.query.batchTime);
    if (batch) query.batchTime = batch;

    if (req.query.search) {
      const s = escapeRegex(String(req.query.search).trim().slice(0, 50));
      query.$or = [{ name: { $regex: s, $options: "i" } }, { phone: { $regex: s } }];
    }

    // 📚 Material Access filters (optional): ?language=English&stage=stage3&material=live|material|locked
    //   live     = stage 3 is their live class
    //   material = stage 3 material only (finished / opened by the admin)
    //   locked   = has this language, but stage 3 is closed
    //   (no material) = live OR material in that stage
    const fLang = normLanguage(req.query.language);
    const fStage = normStage(req.query.stage);
    if (fLang && fStage) {
      const a = fLang === "Hindi" ? "hindiAccess" : "englishAccess";
      const d = fLang === "Hindi" ? "hindiDone" : "englishDone";
      const kind = String(req.query.material || "").toLowerCase();
      const and = [];
      if (kind === "live") and.push({ [`${a}.${fStage}`]: true });
      else if (kind === "material") and.push({ [`${d}.${fStage}`]: true }, { [`${a}.${fStage}`]: { $ne: true } });
      else if (kind === "locked") {
        and.push({ [`${a}.${fStage}`]: { $ne: true } }, { [`${d}.${fStage}`]: { $ne: true } });
        and.push({ $or: STAGE_KEYS.flatMap((st) => [{ [`${a}.${st}`]: true }, { [`${d}.${st}`]: true }]) });
      } else and.push({ $or: [{ [`${a}.${fStage}`]: true }, { [`${d}.${fStage}`]: true }] });
      query.$and = [...(query.$and || []), ...and];
    } else if (fLang) {
      const a = fLang === "Hindi" ? "hindiAccess" : "englishAccess";
      const d = fLang === "Hindi" ? "hindiDone" : "englishDone";
      query.$and = [...(query.$and || []), { $or: STAGE_KEYS.flatMap((st) => [{ [`${a}.${st}`]: true }, { [`${d}.${st}`]: true }]) }];
    }

    const limit = Math.min(Number(req.query.limit) || 0, 500);
    const page = Math.max(Number(req.query.page) || 1, 1);

    let cursor = User.find(query).select(PUBLIC_FIELDS).sort({ createdAt: -1 }).lean();
    if (limit) cursor = cursor.skip((page - 1) * limit).limit(limit);

    const [students, total] = await Promise.all([cursor, User.countDocuments(query)]);

    res.status(200).json({
      success: true,
      total,
      page: limit ? page : 1,
      totalPages: limit ? Math.max(Math.ceil(total / limit), 1) : 1,
      students,
    });
  } catch (error) {
    console.error("Get All Users Error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

const getUsersByStage = async (req, res) => {
  try {
    const query = { role: "student" };
    const stage = normStage(req.query.stage);
    const language = normLanguage(req.query.language) || "English";
    if (stage) query[`${language === "Hindi" ? "hindiAccess" : "englishAccess"}.${stage}`] = true;

    const users = await User.find(query).select(PUBLIC_FIELDS).lean();
    res.status(200).json(users);
  } catch (error) {
    console.error("Get Users By Stage Error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

const getAllTeachersFiltered = async (req, res) => {
  try {
    // Staff Accounts list: trainers + managers + 🗂 office accounts (accountant / quality)
    const query = { role: { $in: [...STAFF_ROLES, "mentor", ...OFFICE_ROLES] } };
    const mode = normMode(req.query.mode);
    const language = normLanguage(req.query.language);
    const stage = normStage(req.query.stage);

    if (mode) query.mode = mode;
    if (language) query.language = language;
    if (!isAll(req.query.stage) && stage) {
      const n = stage.replace("stage", "");
      query.teacherStage = { $regex: `^stage\\s*${n}$`, $options: "i" };
    }

    const teachers = await User.find(query).select(PUBLIC_FIELDS).lean();
    res.status(200).json({ success: true, total: teachers.length, teachers });
  } catch (error) {
    console.error("Get Teachers Error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// =====================================================
// ADMIN: UPDATE ACCESS / STATUS / DELETE
// =====================================================
// Applies englishBatch / hindiBatch from the request body (admin panel).
// Timings of stages that are switched off are cleared. Returns an error message or null.
const applyStageBatches = (user, body) => {
  const english = cleanBatchMap(body.englishBatch);
  const hindi = cleanBatchMap(body.hindiBatch);
  if (english) user.englishBatch = english;
  if (hindi) user.hindiBatch = hindi;

  for (const [accessField, batchField] of [
    ["englishAccess", "englishBatch"],
    ["hindiAccess", "hindiBatch"],
  ]) {
    const access = user[accessField] || {};
    const batches = { ...emptyBatchMap(), ...(user[batchField] ? JSON.parse(JSON.stringify(user[batchField])) : {}) };
    for (const k of STAGE_KEYS) if (access[k] !== true) batches[k] = "";
    user[batchField] = batches;
  }
  return findBatchConflict(user);
};

const updateUserAccess = async (req, res) => {
  try {
    const { userId, mode, onlineSection } = req.body;
    if (!isValidId(userId)) return res.status(400).json({ message: "Valid userId required" });

    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ message: "User not found" });

    // remember what the student had → notify only what is NEW
    const classesBefore = trainerAlerts.classesOf(user);
    const before = {
      mode: user.mode,
      english: { ...(user.englishAccess?.toObject?.() || user.englishAccess || {}) },
      hindi: { ...(user.hindiAccess?.toObject?.() || user.hindiAccess || {}) },
    };

    const english = cleanAccessMap(req.body.englishAccess);
    const hindi = cleanAccessMap(req.body.hindiAccess);
    if (english) user.englishAccess = english;
    if (hindi) user.hindiAccess = hindi;
    // ✅ finished stages (material only). A stage switched ON again is current again → not "done".
    const englishDone = cleanAccessMap(req.body.englishDone);
    const hindiDone = cleanAccessMap(req.body.hindiDone);
    if (englishDone) user.englishDone = englishDone;
    if (hindiDone) user.hindiDone = hindiDone;
    stageAccess.tidy(user);
    if (normMode(mode)) user.mode = normMode(mode);
    if (onlineSection) user.onlineSection = normSection(onlineSection);
    // Admin app sends access + timings together, so the clash check sees the NEW timings
    if (req.body.batchTime !== undefined) {
      const batch = normBatch(req.body.batchTime);
      if (req.body.batchTime && !batch) return res.status(400).json({ message: "Invalid batch timing" });
      user.batchTime = batch || "";
    }

    const clash = applyStageBatches(user, req.body);
    if (clash) return res.status(409).json({ message: clash });

    await user.save();

    if (req.io) {
      req.io.to(String(user._id)).emit("permissions_updated", {
        englishAccess: user.englishAccess,
        hindiAccess: user.hindiAccess,
        englishDone: user.englishDone,
        hindiDone: user.hindiDone,
        englishBatch: user.englishBatch,
        hindiBatch: user.hindiBatch,
        mode: user.mode,
        onlineSection: user.onlineSection,
      });
    }
    notifyAdmins(req, "student_update", { userId: String(user._id), by: req.user && String(req.user._id) === String(user._id) ? "student" : "admin", user: toPublicUser(user) });

    // 🔔 🎉 new stages / 🔄 mode change
    const opened = (old, now) =>
      [1, 2, 3, 4, 5, 6, 7].filter((n) => now && now[`stage${n}`] === true && old[`stage${n}`] !== true);
    notify.stageUnlocked(user._id, "English", opened(before.english, user.englishAccess));
    notify.stageUnlocked(user._id, "Hindi", opened(before.hindi, user.hindiAccess));
    if (before.mode !== user.mode) notify.modeChanged(user);
    // 👋 trainers of the new class: "Online manager … added Venkat to your class"
    trainerAlerts.studentAdded(req, user, classesBefore, "added");

    const out = user.toObject();
    delete out.password;
    delete out.sessionToken;
    delete out.fcmTokens;
    res.status(200).json({ message: "User access updated successfully", user: out });
  } catch (error) {
    console.error("Update User Access Error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

const updateStudentStatus = async (req, res) => {
  try {
    const { userId, feeStatus } = req.body;
    // 💰 accountant: only the fee status — never stream, mode, timings
    const feeOnly = req.user && req.user.role === "accountant";
    const { onlineSection, mode, batchTime } = feeOnly ? {} : req.body;
    if (!isValidId(userId)) return res.status(400).json({ message: "Valid userId required" });

    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ message: "User not found" });
    const beforeMode = user.mode;
    const beforeFee = user.feeStatus;

    if (feeStatus === "paid" || feeStatus === "unpaid") {
      user.feeStatus = feeStatus;
      if (feeStatus === "paid") {
        user.lastFeePaymentDate = new Date();
        user.feeVerifiedBy = req.user._id;
      }
    }
    if (onlineSection) user.onlineSection = normSection(onlineSection);
    if (normMode(mode) && normMode(mode) !== user.mode) {
      // changed here = permanent → forget any temporary change
      user.mode = normMode(mode);
      if (user.modeBase) {
        user.modeBase = "";
        user.modeTempUntil = null;
        require("../../Models/modeChange")
          .updateMany({ userId: user._id, status: "active" }, { $set: { status: "cancelled", endedAt: new Date() } })
          .catch(() => {});
      }
    }
    if (batchTime !== undefined) {
      const batch = normBatch(batchTime);
      if (batchTime && !batch) return res.status(400).json({ message: "Invalid batch timing" });
      user.batchTime = batch || "";
    }

    const clash = feeOnly ? null : applyStageBatches(user, req.body);
    if (clash) return res.status(409).json({ message: clash });

    await user.save();

    if (req.io) {
      req.io.to(String(user._id)).emit("permissions_updated", {
        feeStatus: user.feeStatus,
        onlineSection: user.onlineSection,
        mode: user.mode,
        batchTime: user.batchTime,
        englishBatch: user.englishBatch,
        hindiBatch: user.hindiBatch,
      });
    }
    notifyAdmins(req, "student_update", { userId: String(user._id), by: req.user && String(req.user._id) === String(user._id) ? "student" : "admin", user: toPublicUser(user) });

    // 📅 marked paid / unpaid by hand → keep it in the fee history
    if (user.feeStatus !== beforeFee) await require("../../utils/feeMonth").saveMonth(user);

    // 🔔 fee paid / mode changed
    if (beforeFee !== "paid" && user.feeStatus === "paid") notify.feeApproved(user._id);
    if (beforeMode !== user.mode) notify.modeChanged(user);

    const out = user.toObject();
    delete out.password;
    delete out.sessionToken;
    delete out.fcmTokens;
    res.status(200).json({ message: "Student status updated", user: out });
  } catch (error) {
    console.error("Update Student Status Error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// =====================================================
// BATCH TIMINGS
// =====================================================
// GET /api/batches  (public) — the 7 timings, so apps never hard-code a wrong label
const getBatches = (req, res) => {
  res.status(200).json({ batches: BATCHES.map(({ id, number, label, period }) => ({ id, number, label, period })) });
};

// 🔒 Students can't change a class timing themselves (the office does it in Student Control).
//    They can still pick one that is EMPTY. STUDENT_TIMING_CHANGE=on in api.env allows changes again.
const studentsMayChangeTiming = () => String(process.env.STUDENT_TIMING_CHANGE || "").toLowerCase() === "on";
const TIMING_LOCKED = "Your class timing is set by the office. To change it, please message your trainer.";

// PUT /api/user/batch-time
//   { batchTime }                              → default timing (signup choice)
//   { batchTime, language: "English", stage }  → timing for one enabled stage
const updateMyBatchTime = async (req, res) => {
  try {
    const batch = normBatch(req.body.batchTime);
    if (!batch) return res.status(400).json({ message: "Please choose a valid batch timing" });

    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ message: "User not found" });
    if (user.role !== "student") return res.status(403).json({ message: "Only students choose a batch timing" });

    const stage = req.body.stage ? normStage(req.body.stage) : null;
    if (req.body.stage && !stage) return res.status(400).json({ message: "Invalid stage" });

    if (stage) {
      const language = normLanguage(req.body.language) || "English";
      const accessField = language === "Hindi" ? "hindiAccess" : "englishAccess";
      if (!(user[accessField] && user[accessField][stage] === true)) {
        return res.status(403).json({ message: `${language} ${stage.replace("stage", "Stage ")} is not enabled for you yet.` });
      }
      const field = batchFieldFor(language);
      const map = { ...emptyBatchMap(), ...(user[field] ? JSON.parse(JSON.stringify(user[field])) : {}) };
      // 🔒 the office sets class timings — a student may only fill an EMPTY one
      if (!studentsMayChangeTiming() && map[stage] && normBatch(map[stage]) !== batch) {
        return res.status(403).json({ message: TIMING_LOCKED, code: "TIMING_LOCKED" });
      }
      map[stage] = batch;
      user[field] = map;
    } else {
      if (!studentsMayChangeTiming() && user.batchTime && normBatch(user.batchTime) !== batch) {
        return res.status(403).json({ message: TIMING_LOCKED, code: "TIMING_LOCKED" });
      }
      user.batchTime = batch;
    }

    const clash = findBatchConflict(user);
    if (clash) return res.status(409).json({ message: clash });

    await user.save();

    notifyAdmins(req, "student_update", { userId: String(user._id), by: req.user && String(req.user._id) === String(user._id) ? "student" : "admin", user: toPublicUser(user) });
    if (req.io) {
      req.io.to(String(user._id)).emit("permissions_updated", {
        batchTime: user.batchTime,
        englishBatch: user.englishBatch,
        hindiBatch: user.hindiBatch,
      });
    }

    res.status(200).json({
      message: "Batch timing updated",
      batchTime: user.batchTime,
      englishBatch: user.englishBatch,
      hindiBatch: user.hindiBatch,
      user: toPublicUser(user),
    });
  } catch (error) {
    console.error("Update Batch Time Error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// DELETE /users/:id
//  • a student may delete ONLY their own account (student app "Delete account")
//  • manager/admin may delete students; only admin may delete staff
const deleteUser = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) return res.status(400).json({ message: "Invalid id" });

    const isSelf = String(id) === String(req.user._id);
    const isAdminUser = ADMIN_ROLES.includes(req.user.role);

    if (isSelf && isAdminUser) {
      return res.status(400).json({ message: "Staff accounts cannot delete themselves here." });
    }
    if (!isSelf && !isAdminUser) {
      return res.status(403).json({ message: "Forbidden" });
    }

    const target = await User.findById(id).select("role").lean();
    if (!target) return res.status(404).json({ message: "User not found" });
    if (!isSelf && target.role !== "student" && req.user.role !== "admin") {
      return res.status(403).json({ message: "Only an admin can delete staff accounts." });
    }

    await User.deleteOne({ _id: id });
    notifyAdmins(req, "student_update", { userId: String(id), deleted: true });

    res.status(200).json({ message: "User deleted successfully" });
  } catch (error) {
    console.error("Delete User Error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// =====================================================
// 🔔 PUSH TOKEN — the app sends its Firebase token after login
//   POST   /api/user/push-token  { token }
//   DELETE /api/user/push-token  { token }   (logout)
// =====================================================
const savePushToken = async (req, res) => {
  try {
    const token = String(req.body.token || "").trim();
    if (token.length < 20 || token.length > 4096) return res.status(400).json({ message: "Invalid token" });
    // one phone = one user (a phone that logs into another account moves over)
    await User.updateMany({ _id: { $ne: req.user._id }, fcmTokens: token }, { $pull: { fcmTokens: token } });
    const user = await User.findById(req.user._id).select("role mode fcmTokens");
    if (!user) return res.status(404).json({ message: "User not found" });
    user.fcmTokens = [...(user.fcmTokens || []).filter((t) => t !== token), token].slice(-5);
    await user.save();
    push.later(() => push.syncTopics(user));
    res.status(200).json({ success: true, push: push.isEnabled() });
  } catch (error) {
    console.error("Save push token error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

const removePushToken = async (req, res) => {
  try {
    const token = String(req.body.token || req.query.token || "").trim();
    if (token) {
      await User.updateOne({ _id: req.user._id }, { $pull: { fcmTokens: token } });
      push.later(() => push.dropToken(token));
    }
    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({ message: "Server Error" });
  }
};

module.exports = {
  verifyStaffLoginOtp,
  resendStaffLoginOtp,
  savePushToken,
  removePushToken,
  registerUser,
  loginUser,
  resetPassword,
  getUserProfile,
  getAllUsers,
  getStudentById,
  getUsersByStage,
  getAllTeachersFiltered,
  updateUserAccess,
  updateStudentStatus,
  deleteUser,
  getBatches,
  updateMyBatchTime,
  resetMonthlyFeesForNewMonth,
  catchUpMonthlyReset,
  toPublicUser,
};