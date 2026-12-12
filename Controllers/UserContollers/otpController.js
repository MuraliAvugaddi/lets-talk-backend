// =====================================================
// 🔐 PHONE OTP (MSG91) — replaces Firebase phone auth
//
//   POST /api/otp/send    { phone, purpose: "signup" | "reset" }
//   POST /api/otp/verify  { phone, purpose, otp }  → { otpToken }
//   then:
//   POST /api/register        { ..., otpToken }          (purpose signup)
//   POST /api/reset-password  { phone, newPassword, otpToken } (purpose reset)
//
// Cost control: 6-digit code, 5 min valid, resend after 60 s, max 5 SMS per
// phone per day, max 5 wrong tries per code, + IP rate limit on the route.
// Apple / Google reviewers: OTP_TEST_NUMBERS=9999999999:123456 (no SMS sent).
// =====================================================
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const OtpCode = require("../../Models/otpCode");
const User = require("../../Models/users");
const { sideFilter } = require("../../utils/accountSide");
const { sendOtpSms } = require("../../utils/msg91");
const messageCentral = require("../../utils/messageCentral");
const { destinationFor, fromParts } = require("../../utils/phoneCountry"); // 🌍 +91 / +1 / any country

// Which SMS company sends the OTP:
//   OTP_PROVIDER=messagecentral → Message Central (no own DLT needed)
//   OTP_PROVIDER=msg91          → MSG91 with your DLT template
//   (not set)                   → MSG91 if its keys exist, else printed in the terminal (dev)
const provider = () => String(process.env.OTP_PROVIDER || "msg91").toLowerCase();
const { getJwtSecret } = require("../../middleware/authMiddleware");
const { dateKey } = require("../../utils/time");

const OTP_LENGTH = 6;
const EXPIRY_MIN = Number(process.env.OTP_EXPIRY_MIN || 5);
const RESEND_SEC = Number(process.env.OTP_RESEND_SEC || 60);
const MAX_PER_DAY = Number(process.env.OTP_MAX_PER_DAY || 5);
const MAX_ATTEMPTS = 5;
const TOKEN_MIN = 15; // otpToken valid for 15 min (time to finish signup / type new password)
const PURPOSES = ["signup", "reset", "change", "login"]; // change = student changes their phone number · login = trainer / admin 2-step login (server only)

const cleanPhone = (p) => String(p || "").replace(/\D/g, "").slice(-10);
const phoneCandidates = (p) => {
  const ten = cleanPhone(p);
  return [ten, `91${ten}`, `+91${ten}`, `0${ten}`];
};

// "9999999999:123456,8888888888:111111" → Map
const testNumbers = () =>
  new Map(
    String(process.env.OTP_TEST_NUMBERS || "")
      .split(",")
      .map((x) => x.trim().split(":"))
      .filter(([p, c]) => p && c && /^\d{10}$/.test(cleanPhone(p)) && /^\d{4,8}$/.test(c))
      .map(([p, c]) => [cleanPhone(p), c])
  );

// 🆘 backup sign-up code when the SMS company is down (empty = off)
const signupFallbackCode = () => {
  const c = String(process.env.OTP_SIGNUP_FALLBACK_CODE || "").trim();
  return /^\d{6}$/.test(c) ? c : "";
};

const hash = (phone, purpose, otp) =>
  crypto.createHmac("sha256", getJwtSecret()).update(`${phone}|${purpose}|${otp}`).digest("hex");

const randomOtp = () => String(crypto.randomInt(0, 10 ** OTP_LENGTH)).padStart(OTP_LENGTH, "0");

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// ---------- token handed to register / reset ----------
const signOtpToken = (phone, purpose) =>
  jwt.sign({ typ: "otp", phone, purpose }, getJwtSecret(), { expiresIn: `${TOKEN_MIN}m` });

/** Returns the verified 10-digit phone, or throws */
const verifyOtpToken = (token, purpose) => {
  if (!token || typeof token !== "string") throw new Error("missing");
  const d = jwt.verify(token, getJwtSecret());
  if (d.typ !== "otp" || d.purpose !== purpose || !/^\d{10}$/.test(d.phone || "")) throw new Error("invalid");
  return d.phone;
};

/**
 * 🌍 Which phone (10-digit login key) and where the SMS goes.
 *   New apps: { countryCode: "971", number: "501234567" }
 *   Old apps: { phone: "9876543210" } → India / USA guess, or the country saved on the account
 * → { phone, dest } | { error }
 */
const target = async (body, purpose) => {
  if (body && body.countryCode) {
    const p = fromParts(body.countryCode, body.number || body.phone);
    if (!p) return { error: "Enter a valid mobile number for the selected country." };
    return { phone: p.key, dest: { cc: p.cc, number: p.number } };
  }
  const phone = cleanPhone(body && body.phone);
  if (phone.length !== 10) return { error: "Enter a valid 10-digit mobile number." };
  // forgot password from an old app: use the country saved on the account
  if (purpose === "reset" && require("mongoose").connection.readyState === 1) {
    try {
      const u = await User.findOne({ phone: { $in: phoneCandidates(phone) }, ...sideFilter("student") })
        .select("countryCode phoneNational")
        .lean();
      if (u && u.countryCode && u.countryCode !== "91" && u.phoneNational) {
        return { phone, dest: { cc: u.countryCode, number: u.phoneNational } };
      }
    } catch (_) {}
  }
  return { phone, dest: destinationFor(phone) };
};

// =====================================================
// POST /api/otp/send   { phone } or { countryCode, number }, purpose
// =====================================================
const sendOtp = async (req, res) => {
  try {
    const purpose = String(req.body.purpose || "").toLowerCase();
    const t = await target(req.body, purpose);
    if (t.error) return res.status(400).json({ message: t.error });
    const phone = t.phone;
    // 🌍 country picked in the app (any country), else India / USA guess / api.env map
    const dest = t.dest;
    // unknown country + sign-up + backup code set → no SMS, the student uses the institute's Plan B code
    const planBOnly = !dest && !testNumbers().has(phone) && String(req.body.purpose || "").toLowerCase() === "signup" && !!signupFallbackCode();
    if (!dest && !testNumbers().has(phone) && !planBOnly) {
      return res.status(400).json({
        message: "Please choose your country (+91, +971 …) and type your number. Update the app if you don't see the country list.",
      });
    }
    if (!PURPOSES.includes(purpose)) return res.status(400).json({ message: "Invalid request." });
    // 🔐 staff login code: only sent by the server itself after the right password (never from the app)
    if (purpose === "login" && !req._internal) return res.status(400).json({ message: "Invalid request." });

    // 👥 signup / change happen in the STUDENT app → only a student account blocks the number
    //    (a trainer may also make a student account on their own number)
    const exists = await User.exists({ phone: { $in: phoneCandidates(phone) }, ...sideFilter("student") });
    if (purpose === "signup" && exists) {
      return res.status(409).json({ message: "This number is already registered. Please log in." });
    }
    if (purpose === "change" && exists) {
      return res.status(409).json({ message: "This number is already used by another account." });
    }
    if (purpose === "reset" && !exists) {
      return res.status(404).json({ message: "No account found with this number." });
    }

    const now = new Date();
    const today = dateKey(now);
    let rec = await OtpCode.findOne({ phone, purpose });

    if (rec) {
      const wait = Math.ceil((new Date(rec.lastSentAt).getTime() + RESEND_SEC * 1000 - now.getTime()) / 1000);
      if (wait > 0) {
        return res.status(429).json({ message: `Please wait ${wait} s before asking for a new code.`, resendIn: wait });
      }
      if (rec.day === today && rec.sentToday >= MAX_PER_DAY) {
        return res.status(429).json({ message: "Too many codes today. Please try again tomorrow or contact the institute." });
      }
    }

    // 🍎 store reviewers / test phones: fixed code, no SMS
    const test = testNumbers().get(phone);
    let otp = test || randomOtp();
    let providerRef = "";
    let smsFailed = false; // SMS company failed → student must use the Plan B code

    if (planBOnly) {
      otp = signupFallbackCode(); // no SMS to an unknown country
      console.warn(`🅱️ Unknown country ${phone.slice(0, 2)}******${phone.slice(-2)} → sign-up with backup code only`);
    } else if (!test) {
      let sent;
      if (provider() === "messagecentral" && !module.exports._send) {
        // Message Central creates + checks the code itself
        if (dest.cc !== "91") console.log(`🌍 OTP to +${dest.cc} ${dest.number.slice(0, 2)}******${dest.number.slice(-2)}`);
        sent = await messageCentral.sendOtp(dest.number, OTP_LENGTH, dest.cc);
        if (sent.ok) {
          providerRef = sent.ref;
          otp = "";
        }
      } else if (dest.cc !== "91" && !module.exports._send) {
        sent = { ok: false, error: "MSG91 sends only to India" }; // foreign numbers need OTP_PROVIDER=messagecentral
      } else {
        sent = await (module.exports._send || sendOtpSms)(phone, otp, EXPIRY_MIN);
      }

      if (!sent.ok) {
        // 🆘 SMS company is down → NEW students can still sign up with the
        // institute's backup code (api.env: OTP_SIGNUP_FALLBACK_CODE=246810).
        // Only for sign-up (never for password reset). Remove the line to stop it.
        const backup = signupFallbackCode();
        if (purpose !== "signup" || !backup) {
          console.error(`📵 OTP SMS failed (${provider()}: ${(sent && sent.error) || "unknown"}) for ${purpose}`);
          return res.status(502).json({ message: "Could not send the SMS. Please try again in a minute." });
        }
        console.warn(
          `🆘 SMS failed (${provider()}: ${(sent && sent.error) || "unknown"}) → backup sign-up code for ${phone.slice(0, 2)}******${phone.slice(-2)}`
        );
        otp = backup;
        providerRef = "";
        smsFailed = true;
      }
    }

    const sameDay = rec && rec.day === today;
    await OtpCode.updateOne(
      { phone, purpose },
      {
        $set: {
          codeHash: otp ? hash(phone, purpose, otp) : "",
          providerRef,
          expiresAt: new Date(now.getTime() + EXPIRY_MIN * 60000),
          attempts: 0,
          lastSentAt: now,
          day: today,
          sentToday: sameDay ? rec.sentToday + 1 : 1,
          verifiedAt: null,
        },
      },
      { upsert: true }
    );

    res.status(200).json({
      success: true,
      planB: planBOnly || smsFailed, // app shows "use the Plan B code" instead of "code sent"
      message: planBOnly
        ? "We can't send an SMS to this country yet. Enter the code given by the institute."
        : smsFailed
        ? "SMS could not be sent right now. Tap Plan B to get the institute's code, or try again in a few minutes."
        : `Code sent to +${(dest && dest.cc) || "91"} ${(dest ? dest.number : phone).slice(0, 2)}******${(dest ? dest.number : phone).slice(-2)}`,
      phone, // 10-digit login number (send this back to /otp/verify and /register)
      expiresIn: EXPIRY_MIN * 60,
      resendIn: RESEND_SEC,
      length: OTP_LENGTH,
    });
  } catch (error) {
    console.error("Send OTP Error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// =====================================================
// POST /api/otp/verify
// =====================================================
const verifyOtp = async (req, res) => {
  try {
    const purpose = String(req.body.purpose || "").toLowerCase();
    if (purpose === "login" && !req._internal) return res.status(400).json({ message: "Invalid request." });
    const p = req.body.countryCode ? fromParts(req.body.countryCode, req.body.number || req.body.phone) : null;
    const phone = p ? p.key : cleanPhone(req.body.phone);
    const otp = String(req.body.otp || "").replace(/\D/g, "");
    if (phone.length !== 10 || !PURPOSES.includes(purpose) || otp.length < 4) {
      return res.status(400).json({ message: "Enter the code you received." });
    }

    const rec = await OtpCode.findOne({ phone, purpose });
    if (!rec || rec.verifiedAt) {
      return res.status(400).json({ message: "Please request a new code." });
    }
    if (new Date(rec.expiresAt).getTime() < Date.now()) {
      return res.status(400).json({ message: "This code has expired. Tap Resend to get a new one.", expired: true });
    }
    if (rec.attempts >= MAX_ATTEMPTS) {
      return res.status(429).json({ message: "Too many wrong tries. Tap Resend to get a new code." });
    }

    let correct;
    // 🅱️ Plan B for SIGN-UP only: SMS didn't arrive → the institute's backup code also works
    //    (api.env: OTP_SIGNUP_FALLBACK_CODE=939831 · change it often · never works for password reset)
    const backup = signupFallbackCode();
    if (purpose === "signup" && backup && otp === backup) {
      correct = true;
      console.warn(`🅱️ Backup sign-up code used for ${phone.slice(0, 2)}******${phone.slice(-2)}`);
    } else if (rec.providerRef) {
      const r = await messageCentral.verifyOtp(rec.providerRef, otp);
      if (r === "expired") {
        return res.status(400).json({ message: "This code has expired. Tap Resend to get a new one.", expired: true });
      }
      if (r === "error") {
        return res.status(502).json({ message: "Could not check the code right now. Please try again." });
      }
      correct = r === "ok";
    } else {
      correct = !!rec.codeHash && safeEqual(rec.codeHash, hash(phone, purpose, otp));
    }

    if (!correct) {
      rec.attempts += 1;
      await rec.save();
      const left = MAX_ATTEMPTS - rec.attempts;
      return res.status(400).json({
        message: left > 0 ? `Wrong code. ${left} ${left === 1 ? "try" : "tries"} left.` : "Too many wrong tries. Tap Resend.",
        attemptsLeft: left,
      });
    }

    rec.verifiedAt = new Date(); // a code works only once
    await rec.save();
    res.status(200).json({ success: true, otpToken: signOtpToken(phone, purpose), phone, expiresIn: TOKEN_MIN * 60 });
  } catch (error) {
    console.error("Verify OTP Error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// =====================================================
// POST /api/otp/check-phone  { phone } → { exists }
// Sign-up step 1: tell the student RIGHT AWAY that the number already has an
// account (instead of after filling every screen). No SMS is sent.
// =====================================================
const checkPhone = async (req, res) => {
  try {
    const p = req.body.countryCode ? fromParts(req.body.countryCode, req.body.number || req.body.phone) : null;
    if (req.body.countryCode && !p) return res.status(400).json({ message: "Enter a valid mobile number for the selected country." });
    const phone = p ? p.key : cleanPhone(req.body.phone);
    if (phone.length !== 10) return res.status(400).json({ message: "Enter a valid 10-digit mobile number." });
    const exists = !!(await User.exists({ phone: { $in: phoneCandidates(phone) }, ...sideFilter("student") }));
    res.status(200).json({ exists, phone });
  } catch (error) {
    console.error("Check phone Error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

module.exports = {
  checkPhone,
  sendOtp,
  verifyOtp,
  verifyOtpToken,
  _internal: { hash, randomOtp, testNumbers, signOtpToken, cleanPhone },
};
