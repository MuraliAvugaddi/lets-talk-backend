const User = require("../../Models/users");
const FeeHistory = require("../../Models/feeHistory");
const { uploadBufferToCloudinary, deleteFromCloudinary } = require("../../utils/cloudinary");
const { monthKey } = require("../../utils/time");
const { isValidId, normLanguage } = require("../../utils/normalize");
const feeMonth = require("../../utils/feeMonth"); // 📅 fee month by month (history survives the monthly reset)
const FeeMonth = require("../../Models/feeMonth");

const notifyAdmins = (req, event, payload) => {
  if (req.io) req.io.to("admin_room").emit(event, payload);
};

const anyOn = (m) => !!m && Object.values(typeof m.toObject === "function" ? m.toObject() : m).some((v) => v === true);

const isBoth = (v) => ["both", "all", "english+hindi", "english & hindi"].includes(String(v || "").trim().toLowerCase());

// Which course a fee is for: what the student picked (English / Hindi / Both), else guessed from their enabled stages
const feeLanguageOf = (user, picked) => {
  if (isBoth(picked)) return "Both";
  const lang = normLanguage(picked);
  if (lang) return lang;
  if (user.feeLanguage) return user.feeLanguage;
  if (anyOn(user.hindiAccess) && !anyOn(user.englishAccess)) return "Hindi";
  if (user.language === "Hindi" && !anyOn(user.englishAccess)) return "Hindi";
  return "English";
};

// The student's own id: from the login token, else (transition mode) from body/query
const studentIdOf = (req) => (req.user ? String(req.user._id) : String(req.body?.userId || req.query?.userId || ""));

const money = (v) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n > 0 ? n : 0;
};
const balanceOf = (user) => Math.max(money(user.feeAmountDue) - money(user.feeAmountPaid), 0);

// 🧾 screenshots waiting for the manager. UPI limit → a student may send ₹2,000 + ₹700
// as 2 screenshots at once (max 3). Old uploads (before this list) → one entry.
const MAX_PENDING = 3;
const pendingOf = (u) => {
  const list = (u.feePending || [])
    .filter((p) => p && p.url)
    .map((p) => ({ url: p.url, publicId: p.publicId || "", amount: money(p.amount), language: p.language || "", at: p.at || null }));
  if (!list.length && ["pending_verification", "rejected"].includes(u.feePaymentStatus) && u.feePaymentScreenshot) {
    list.push({
      url: u.feePaymentScreenshot,
      publicId: u.feeScreenshotPublicId || "",
      amount: 0,
      language: u.feeLanguage || "",
      at: u.feeSubmittedAt || null,
    });
  }
  return list;
};
const publicPending = (u) => pendingOf(u).map(({ publicId, ...p }) => p); // never send Cloudinary ids

// 🧩 which class the student is in right now: English / Hindi stages + online stream
//    → shown on the admin fee screen ("Online • English Stage 6 • Stream E2")
const STAGES = ["stage1", "stage2", "stage3", "stage4", "stage5", "stage6", "stage7"];
const stagesOn = (m) => {
  const o = m && typeof m.toObject === "function" ? m.toObject() : m || {};
  return STAGES.filter((k) => o[k] === true).map((k) => Number(k.replace("stage", "")));
};
const classInfo = (u) => {
  const englishStages = stagesOn(u.englishAccess);
  const sec = String(u.onlineSection || "").trim().toUpperCase();
  const online = String(u.mode || "online").toLowerCase() !== "offline";
  return {
    englishStages,
    hindiStages: stagesOn(u.hindiAccess),
    // stream only for ONLINE English (A → E1, B → E2 … in the apps)
    stream: online && englishStages.length && /^[A-E]$/.test(sec) ? sec : "",
  };
};

const feeStatusView = (user) => ({
  feeStatus: user.feeStatus,
  feePaymentStatus: user.feePaymentStatus,
  feePaymentScreenshot: user.feePaymentScreenshot || "",
  feeSubmittedAt: user.feeSubmittedAt,
  feeLanguage: user.feeLanguage || "",
  lastFeePaymentDate: user.lastFeePaymentDate,
  // 💰 part payment
  feeAmountDue: money(user.feeAmountDue),
  feeAmountPaid: money(user.feeAmountPaid),
  feeBalance: balanceOf(user),
  feePayments: (user.feePayments || []).map((p) => ({ amount: p.amount, language: p.language, at: p.at, screenshot: p.screenshot || "" })),
  // 🧾 screenshots waiting for the manager (amount = what the student said)
  feePending: publicPending(user),
  maxPending: MAX_PENDING,
  // ✉️ why the manager did not accept the last screenshot
  feeRejectReason: user.feeRejectReason || "",
  canDelete: ["pending_verification", "rejected"].includes(user.feePaymentStatus) && !!user.feePaymentScreenshot,
});

// =====================================================
// STUDENT: upload payment screenshot
// POST /api/fee/upload-fee-screenshot  (multipart: screenshot, userId, language = English | Hindi)
// Uploading again while "waiting for verification" replaces the old screenshot.
// =====================================================
const uploadFeeScreenshot = async (req, res) => {
  try {
    const userId = studentIdOf(req);
    if (!isValidId(userId)) return res.status(400).json({ message: "Valid userId required" });
    if (!req.file) return res.status(400).json({ message: "No screenshot file uploaded" });

    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ message: "User not found" });
    if (user.isDropout) {
      return res.status(403).json({ message: "Your classes are paused, so no fee is due. Please contact the institute to rejoin." });
    }
    if (user.feeStatus === "paid" || user.feePaymentStatus === "verified") {
      return res.status(400).json({ message: "Your fee for this month is already verified." });
    }

    // add = "one more screenshot" (₹2,000 sent, now the ₹700). Without it (old apps, or after a
    // rejection) the new screenshot REPLACES the ones waiting — same as before.
    const add = ["1", "true"].includes(String((req.body && req.body.add) || "").toLowerCase());
    let pending = pendingOf(user);
    let replaced = [];
    if (!add || user.feePaymentStatus === "rejected") {
      replaced = pending;
      pending = [];
    }
    if (pending.length >= MAX_PENDING) {
      return res.status(400).json({
        message: `You already sent ${MAX_PENDING} screenshots. Please wait — the manager will check them soon.`,
      });
    }

    const cloudinaryResponse = await uploadBufferToCloudinary(req.file.buffer);
    const language = feeLanguageOf(user, req.body.language);
    pending.push({
      url: cloudinaryResponse.secure_url,
      publicId: cloudinaryResponse.public_id || "",
      amount: money(req.body.amount), // 💰 what the student says is in this screenshot (₹2,700 / ₹2,000 / ₹700 …)
      language,
      at: new Date(),
    });

    user.feePending = pending;
    user.feePaymentScreenshot = cloudinaryResponse.secure_url;
    user.feeScreenshotPublicId = cloudinaryResponse.public_id || "";
    user.feePaymentStatus = "pending_verification";
    user.feeSubmittedAt = new Date();
    user.feeLanguage = language;
    user.feeRejectReason = "";
    await user.save();

    // replaced screenshots → remove the old files (approved ones are never in this list)
    for (const old of replaced) if (old.publicId) deleteFromCloudinary(old.publicId, "image");

    notifyAdmins(req, "fee_update", { userId: user._id });
    notifyAdmins(req, "student_update", { userId: String(user._id), feeStatus: user.feeStatus });

    res.status(200).json({
      success: true,
      message:
        pending.length > 1
          ? `Screenshot ${pending.length} uploaded, waiting for manager review.`
          : "Screenshot uploaded successfully, waiting for manager review.",
      url: cloudinaryResponse.secure_url,
      ...feeStatusView(user),
    });
  } catch (error) {
    console.error("Cloudinary Upload Error:", error);
    const why = error && error.message ? error.message : "unknown";
    res.status(500).json({ message: `Upload failed on the server (${why}). Please try again.` });
  }
};

// =====================================================
// STUDENT: my fee status  GET /api/fee/my-status?userId=
// =====================================================
const getMyFeeStatus = async (req, res) => {
  try {
    const userId = studentIdOf(req);
    if (!isValidId(userId)) return res.status(400).json({ message: "Valid userId required" });
    const user = await User.findById(userId).select(
      "feeStatus feePaymentStatus feePaymentScreenshot feeScreenshotPublicId feeSubmittedAt feeLanguage lastFeePaymentDate feeAmountDue feeAmountPaid feePayments feePending feeRejectReason"
    );
    if (!user) return res.status(404).json({ message: "User not found" });
    res.status(200).json({ success: true, ...feeStatusView(user) });
  } catch (error) {
    console.error("My fee status error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// =====================================================
// STUDENT: delete a wrong screenshot  DELETE /api/fee/my-screenshot?userId=
// Only while it is waiting for verification (or was rejected).
// =====================================================
const deleteMyFeeScreenshot = async (req, res) => {
  try {
    const userId = studentIdOf(req);
    if (!isValidId(userId)) return res.status(400).json({ message: "Valid userId required" });
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ message: "User not found" });
    let pending = pendingOf(user);
    if (!["pending_verification", "rejected"].includes(user.feePaymentStatus) || !pending.length) {
      return res.status(400).json({
        message: user.feePaymentStatus === "verified" ? "This payment is already verified." : "No screenshot to delete.",
      });
    }

    // ?index=1 → only that screenshot (new app); nothing → all waiting screenshots (old app)
    const raw = req.query && req.query.index;
    const idx = raw === undefined || raw === "" ? NaN : Number(raw);
    let removed;
    if (Number.isInteger(idx) && idx >= 0 && idx < pending.length) {
      removed = pending.splice(idx, 1);
    } else {
      removed = pending;
      pending = [];
    }

    user.feePending = pending;
    if (pending.length) {
      const last = pending[pending.length - 1];
      user.feePaymentScreenshot = last.url;
      user.feeScreenshotPublicId = last.publicId || "";
    } else {
      const hadPart = money(user.feeAmountPaid) > 0;
      user.feePaymentScreenshot = "";
      user.feeScreenshotPublicId = "";
      user.feePaymentStatus = hadPart ? "partial" : "not_submitted"; // part payment already received stays
      user.feeSubmittedAt = null;
      if (!hadPart) user.feeLanguage = "";
    }
    await user.save();
    for (const r of removed) if (r.publicId) deleteFromCloudinary(r.publicId, "image");

    notifyAdmins(req, "fee_update", { userId: user._id });
    res.status(200).json({ success: true, message: "Screenshot deleted.", ...feeStatusView(user) });
  } catch (error) {
    console.error("Delete fee screenshot error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// =====================================================
// MANAGER: approve / reject
//   { userId, status: "verified" | "rejected", amount?, totalFee? }
//   amount   = money received in THIS screenshot (e.g. 1500)
//   totalFee = this month's full fee (e.g. 2700, or 5400 for both courses)
//   amount + earlier parts < totalFee → "partial": student sees ₹ left + gets a notification
//   no amount → full payment (old admin app keeps working)
// =====================================================
const verifyFeePayment = async (req, res) => {
  try {
    const { userId, status } = req.body;
    if (!isValidId(userId)) return res.status(400).json({ message: "Valid userId required" });
    if (!["verified", "rejected"].includes(status)) {
      return res.status(400).json({ message: "status must be 'verified' or 'rejected'" });
    }

    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ message: "User not found" });

    const notify = require("../../utils/notify");
    let message = `Fee status updated to ${status}`;
    let partial = false;
    let receivedNow = 0; // money in the screenshot(s) just approved

    const reason = String(req.body.reason || "").trim().slice(0, 300);
    if (status === "rejected") {
      // a part payment already accepted this month stays counted
      user.feeStatus = "unpaid";
      user.feePaymentStatus = "rejected";
      user.feeRejectReason = reason;
    } else {
      user.feeRejectReason = "";
      const pending = pendingOf(user);
      // amounts: [2000, 700] = one amount per waiting screenshot (new admin app)
      const amounts = Array.isArray(req.body.amounts) ? req.body.amounts.map(money) : null;
      if (amounts && amounts.length !== pending.length) {
        return res.status(409).json({ message: "The student changed the screenshots. Refresh and check again." });
      }
      const hasAmount = !!amounts || (req.body.amount !== undefined && req.body.amount !== null && req.body.amount !== "");
      const amount = amounts ? amounts.reduce((a, b) => a + b, 0) : money(req.body.amount);
      if (hasAmount && !amount) return res.status(400).json({ message: "Enter the amount received (more than 0)." });

      const totalFee = money(req.body.totalFee) || money(user.feeAmountDue) || amount;
      const paidBefore = money(user.feeAmountPaid);
      const paidNow = hasAmount ? paidBefore + amount : Math.max(paidBefore, totalFee);

      // every waiting screenshot becomes a payment of this month (kept as proof)
      const at = new Date();
      const byName = req.user ? req.user.name || "" : "";
      const entry = (p, a) => ({ amount: a, language: p.language || user.feeLanguage || "", screenshot: p.url, at, byName });
      let added = [];
      if (amounts) {
        added = pending.map((p, i) => entry(p, amounts[i])).filter((p) => p.amount > 0); // ₹0 = not a payment
      } else if (hasAmount) {
        if (pending.length <= 1) {
          added = [entry(pending[0] || { url: user.feePaymentScreenshot || "" }, amount)];
        } else {
          // one total for several screenshots: use the student's amounts when they add up, else all on the last
          const claims = pending.map((p) => p.amount);
          const fits = claims.reduce((a, b) => a + b, 0) === amount;
          added = pending.map((p, i) => entry(p, fits ? claims[i] : i === pending.length - 1 ? amount : 0));
        }
      } else {
        added = pending.map((p) => entry(p, 0)); // old admin app (no amount) → screenshots kept as proof
      }
      user.feePayments = [...(user.feePayments || []), ...added];
      user.feePending = [];
      receivedNow = amount;
      user.feeAmountDue = totalFee;
      user.feeAmountPaid = paidNow;
      user.lastFeePaymentDate = new Date();

      if (hasAmount && totalFee > 0 && paidNow < totalFee) {
        // 💰 part payment
        partial = true;
        user.feeStatus = "unpaid";
        user.feePaymentStatus = "partial";
        message = `₹${amount} saved • ₹${totalFee - paidNow} left of ₹${totalFee}`;
      } else {
        user.feeStatus = "paid";
        user.feePaymentStatus = "verified";
        message = hasAmount ? `Fully paid • ₹${paidNow} of ₹${totalFee}` : "Payment approved";
      }
    }
    user.feeVerifiedBy = req.user ? req.user._id : null;
    await user.save();
    await feeMonth.saveMonth(user); // 📅 keep this month in the student's fee history

    notifyAdmins(req, "fee_update", { userId: user._id });
    notifyAdmins(req, "student_update", { userId: String(user._id), feeStatus: user.feeStatus });
    if (req.io) {
      req.io.to(String(user._id)).emit("permissions_updated", {
        feeStatus: user.feeStatus,
        feePaymentStatus: user.feePaymentStatus,
      });
    }

    // 🔔
    if (status === "rejected") notify.feeRejected(user._id, reason);
    else if (partial) notify.feePartial(user._id, receivedNow, balanceOf(user), money(user.feeAmountDue));
    else notify.feeApproved(user._id);

    res.status(200).json({ success: true, message, ...feeStatusView(user) });
  } catch (error) {
    console.error("Verify Fee Error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// Every row gets feeLanguage (old uploads have none → guessed from enabled stages)
// + the class (stages + stream) + which payment of the month this screenshot is
const withLanguage = (students) =>
  students.map(({ englishAccess, hindiAccess, feePayments, feePending, feeScreenshotPublicId, ...s }) => {
    const payments = (feePayments || []).map((p) => ({
      amount: money(p.amount),
      language: p.language || "",
      screenshot: p.screenshot || "", // earlier screenshot of this month (admin can open it)
      at: p.at,
      byName: p.byName || "",
    }));
    return {
      ...s,
      ...classInfo({ ...s, englishAccess, hindiAccess }),
      feeLanguage: feeLanguageOf({ ...s, englishAccess, hindiAccess }, s.feeLanguage),
      feeAmountDue: money(s.feeAmountDue),
      feeAmountPaid: money(s.feeAmountPaid),
      feeBalance: balanceOf(s),
      feePayments: payments,
      // 🧾 waiting screenshots + the amount the student says is in each (₹2,000 + ₹700)
      feePending: publicPending({ ...s, feePending, feeScreenshotPublicId }),
      // 2 = "2nd screenshot this month" (₹2,000 first, now the ₹700 left)
      paymentNumber: s.feePaymentStatus === "pending_verification" ? payments.length + 1 : payments.length,
    };
  });

const getPendingFeeSubmissions = async (req, res) => {
  try {
    const students = await User.find({ feePaymentStatus: "pending_verification" })
      .select("name phone countryCode phoneNational mode onlineSection language feeLanguage englishAccess hindiAccess feePaymentScreenshot feeSubmittedAt feePaymentStatus feeAmountDue feeAmountPaid feePayments feePending feeRejectReason")
      .sort({ feeSubmittedAt: 1 })
      .lean();
    res.status(200).json({ success: true, students: withLanguage(students) });
  } catch (error) {
    console.error("Get Pending Fees Error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

const getAllFeeHistory = async (req, res) => {
  try {
    const [totalStudents, totalPaid, totalPartial, historyRecords, students] = await Promise.all([
      User.countDocuments({ role: "student", isDropout: { $ne: true } }),
      User.countDocuments({ role: "student", isDropout: { $ne: true }, feeStatus: "paid" }),
      User.countDocuments({ role: "student", isDropout: { $ne: true }, feeStatus: { $ne: "paid" }, feeAmountPaid: { $gt: 0 } }),
      FeeHistory.find({}).sort({ archivedAt: -1 }).lean(),
      User.find({ feePaymentStatus: { $in: ["verified", "rejected", "pending_verification", "partial"] } })
        .select("name phone countryCode phoneNational mode onlineSection language feeLanguage englishAccess hindiAccess feePaymentScreenshot feeSubmittedAt feePaymentStatus lastFeePaymentDate feeAmountDue feeAmountPaid feePayments feePending feeRejectReason")
        .sort({ updatedAt: -1 })
        .lean(),
    ]);

    const currentLiveSummary = {
      monthYear: monthKey(),
      totalStudents,
      totalPaid,
      totalUnpaid: totalStudents - totalPaid,
      totalPartial,
      isCurrentMonth: true,
    };

    res.status(200).json({
      success: true,
      students: withLanguage(students),
      currentMonth: currentLiveSummary,
      history: [currentLiveSummary, ...historyRecords],
      months: await reportMonths(), // 📅 Dec 2026 (this month) · Nov 2026 · … → month picker
    });
  } catch (error) {
    console.error("Get Fee History Error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// =====================================================
// MANAGER: who paid / who did not — per course, stage and stream
// GET /api/fee/overview → every active student (light) + their fee state
//   upload = "not_uploaded" | "pending" | "partial" | "paid" | "rejected"
// The admin app groups it: English Stage 6 → Stream E1: 80 students,
// 52 uploaded, 28 not yet (with a message button).
// =====================================================
const uploadState = (u) => {
  if (u.feeStatus === "paid" || u.feePaymentStatus === "verified") return "paid";
  if (u.feePaymentStatus === "pending_verification") return "pending";
  if (u.feePaymentStatus === "partial") return "partial";
  if (u.feePaymentStatus === "rejected") return "rejected";
  return "not_uploaded";
};

// months the manager can pick in the month report: this month + every saved month
const reportMonths = async () => {
  let saved = [];
  try {
    if (feeMonth._ready()) saved = await FeeMonth.distinct("monthYear");
  } catch (e) {
    console.error("fee months list:", e.message); // the live month still works
  }
  const all = [...new Set([monthKey(), ...saved])].filter(feeMonth.isMonthKey);
  all.sort((a, b) => feeMonth.parseKey(b) - feeMonth.parseKey(a));
  return all.map((k) => ({ monthYear: k, label: feeMonth.labelOf(k), current: k === monthKey() }));
};

const getFeeOverview = async (req, res) => {
  try {
    // 📅 ?month=11-2026 → a past month (saved on the 1st); nothing / this month → live
    const month = String((req.query && req.query.month) || "").trim();
    if (month && month !== monthKey()) {
      if (!feeMonth.isMonthKey(month)) return res.status(400).json({ message: "month must look like 11-2026" });
      const [records, months] = await Promise.all([FeeMonth.find({ monthYear: month }).lean(), reportMonths()]);
      return res.status(200).json({
        success: true,
        monthYear: month,
        label: feeMonth.labelOf(month),
        current: false,
        months,
        students: feeMonth.reportRows(records),
      });
    }
    const students = await User.find({ role: "student", isDropout: { $ne: true } })
      .select("name phone countryCode phoneNational mode onlineSection language englishAccess hindiAccess feeStatus feePaymentStatus feeAmountDue feeAmountPaid feeSubmittedAt")
      .lean();
    const rows = students
      .map((u) => ({
        _id: u._id,
        name: u.name || "",
        phone: u.phone || "",
        countryCode: u.countryCode || "",
        phoneNational: u.phoneNational || "",
        mode: String(u.mode || "online").toLowerCase(),
        ...classInfo(u),
        upload: uploadState(u),
        feeAmountPaid: money(u.feeAmountPaid),
        feeAmountDue: money(u.feeAmountDue),
        feeBalance: balanceOf(u),
        feeSubmittedAt: u.feeSubmittedAt || null,
      }))
      .filter((r) => r.englishStages.length || r.hindiStages.length); // no class yet → not counted
    res.status(200).json({
      success: true,
      monthYear: monthKey(),
      label: feeMonth.labelOf(monthKey()),
      current: true,
      months: await reportMonths(),
      students: rows,
    });
  } catch (error) {
    console.error("Fee overview error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// =====================================================
// MANAGER: send a message to students (push + their Messages page)
// POST /api/fee/message { userIds: [...], text }
// e.g. "Your screenshot is not clear, please upload it again"
//      "Please pay this month's fee and upload the screenshot"
// =====================================================
const MAX_MESSAGE_TO = 1000;
const sendFeeMessage = async (req, res) => {
  try {
    const text = String(req.body?.text || "").trim();
    const ids = [...new Set((Array.isArray(req.body?.userIds) ? req.body.userIds : []).map(String))].filter(isValidId);
    if (!text) return res.status(400).json({ message: "Write a message first." });
    if (text.length > 500) return res.status(400).json({ message: "Message is too long (max 500 letters)." });
    if (!ids.length) return res.status(400).json({ message: "Choose at least one student." });
    if (ids.length > MAX_MESSAGE_TO) return res.status(400).json({ message: `Max ${MAX_MESSAGE_TO} students at once.` });
    const found = await User.find({ _id: { $in: ids }, role: "student" }).select("_id").lean();
    const to = found.map((u) => String(u._id));
    if (!to.length) return res.status(404).json({ message: "Students not found." });
    require("../../utils/notify").feeMessage(to, text);
    res.status(200).json({ success: true, sent: to.length, message: `Message sent to ${to.length} student${to.length === 1 ? "" : "s"}.` });
  } catch (error) {
    console.error("Fee message error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// =====================================================
// MANAGER: fee screenshots of a PAST month (History tab → "Nov 2026")
// GET /api/fee/history/month?month=11-2026
// On the 1st the live list starts empty for the new month (January shows only
// January). December stays here — every student's screenshots, amounts, status.
// =====================================================
const STATUS_OF_MONTH = { paid: "verified", partial: "partial", pending: "pending_verification", rejected: "rejected", not_paid: "not_submitted" };
const getFeeHistoryMonth = async (req, res) => {
  try {
    const month = String((req.query && req.query.month) || "").trim();
    if (!feeMonth.isMonthKey(month)) return res.status(400).json({ message: "month must look like 11-2026" });
    const [records, months] = await Promise.all([FeeMonth.find({ monthYear: month }).lean(), reportMonths()]);
    const summary = { total: 0, paid: 0, partial: 0, pending: 0, rejected: 0, notPaid: 0, amount: 0 };
    const students = [];
    for (const r of records) {
      if (r.status === "paused") continue; // dropout that month
      summary.total++;
      summary.amount += money(r.amountPaid);
      if (r.status === "paid") summary.paid++;
      else if (r.status === "partial") summary.partial++;
      else if (r.status === "pending") summary.pending++;
      else if (r.status === "rejected") summary.rejected++;
      else summary.notPaid++;
      const payments = (r.payments || []).map((p) => ({ ...p, amount: money(p.amount) }));
      const lastAt = payments.length ? payments[payments.length - 1].at : null;
      students.push({
        _id: r.student,
        name: r.name || "",
        phone: r.phone || "",
        mode: r.mode || "online",
        englishStages: r.englishStages || [],
        hindiStages: r.hindiStages || [],
        stream: r.stream || "",
        language: (r.englishStages || []).length && (r.hindiStages || []).length ? "Both" : (r.hindiStages || []).length ? "Hindi" : "English",
        feeLanguage: (payments[0] && payments[0].language) || "",
        feePaymentStatus: STATUS_OF_MONTH[r.status] || "not_submitted",
        feeStatus: r.status === "paid" ? "paid" : "unpaid",
        feeAmountDue: money(r.amountDue),
        feeAmountPaid: money(r.amountPaid),
        feeBalance: Math.max(money(r.amountDue) - money(r.amountPaid), 0),
        feePayments: payments,
        feePending: [],
        feePaymentScreenshot: r.screenshot || (payments.length ? payments[payments.length - 1].screenshot : ""),
        feeSubmittedAt: lastAt || r.updatedAt || null,
        lastFeePaymentDate: lastAt,
        paymentNumber: payments.length,
        monthYear: month,
        pastMonth: true, // read-only in the admin app
      });
    }
    students.sort((a, b) => new Date(b.feeSubmittedAt || 0) - new Date(a.feeSubmittedAt || 0));
    res.status(200).json({ success: true, monthYear: month, label: feeMonth.labelOf(month), months, summary, students });
  } catch (error) {
    console.error("Fee history month error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// =====================================================
// MANAGER: approved a screenshot by mistake → remove it
// POST /api/fee/remove-payment { userId, index, reason }   (index = which payment of this month)
//      { userId, all: true, reason }                       (everything this month → start again)
// The student gets a notification ("… please upload it again") and can upload a new screenshot.
// Money of the other screenshots stays counted (₹2,000 ok + ₹700 wrong → ₹2,000 paid, ₹700 left).
// =====================================================
const removeFeePayment = async (req, res) => {
  try {
    const { userId } = req.body || {};
    if (!isValidId(userId)) return res.status(400).json({ message: "Valid userId required" });
    const user = await User.findById(userId);
    if (!user || (user.role && user.role !== "student")) return res.status(404).json({ message: "Student not found" });

    const reason = String(req.body.reason || "").trim().slice(0, 300);
    const payments = [...(user.feePayments || [])];
    const all = req.body.all === true || String(req.body.all) === "true";
    const idx = Number(req.body.index);
    let removed = [];
    if (all) {
      if (!payments.length && user.feeStatus !== "paid" && user.feePaymentStatus !== "partial") {
        return res.status(400).json({ message: "Nothing approved this month." });
      }
      removed = payments.splice(0);
    } else if (Number.isInteger(idx) && idx >= 0 && idx < payments.length) {
      removed = payments.splice(idx, 1);
    } else {
      return res.status(400).json({ message: "Choose the screenshot to remove." });
    }

    const paid = payments.reduce((sum, p) => sum + money(p.amount), 0);
    const due = money(user.feeAmountDue);
    const stillPaid = paid > 0 && due > 0 && paid >= due; // removed a duplicate → fee is still complete
    const waiting = user.feePaymentStatus === "pending_verification" && (user.feePending || []).length > 0;

    user.feePayments = payments;
    user.feeAmountPaid = paid;
    if (stillPaid) {
      user.feeStatus = "paid";
      user.feePaymentStatus = "verified";
    } else if (waiting) {
      user.feeStatus = "unpaid"; // new screenshots are already waiting → keep them for the manager
    } else if (paid > 0) {
      user.feeStatus = "unpaid";
      user.feePaymentStatus = "partial";
      user.feePaymentScreenshot = payments[payments.length - 1].screenshot || "";
      user.feeScreenshotPublicId = "";
    } else {
      // nothing left → the student must upload again (shows the removed screenshot + the reason)
      user.feeStatus = "unpaid";
      user.feePaymentStatus = "rejected";
      user.feePending = [];
      user.feePaymentScreenshot = (removed.length && removed[removed.length - 1].screenshot) || user.feePaymentScreenshot || "";
      user.feeScreenshotPublicId = ""; // the approved file stays (it is in the fee history)
    }
    if (!stillPaid) user.feeRejectReason = reason || "Removed by the manager";
    user.feeVerifiedBy = req.user ? req.user._id : user.feeVerifiedBy;
    await user.save();
    await feeMonth.saveMonth(user);

    notifyAdmins(req, "fee_update", { userId: user._id });
    notifyAdmins(req, "student_update", { userId: String(user._id), feeStatus: user.feeStatus });
    if (req.io) {
      req.io.to(String(user._id)).emit("permissions_updated", {
        feeStatus: user.feeStatus,
        feePaymentStatus: user.feePaymentStatus,
      });
    }
    if (!stillPaid) require("../../utils/notify").feeRemoved(user._id, reason);

    const gone = removed.reduce((sum, p) => sum + money(p.amount), 0);
    res.status(200).json({
      success: true,
      message: stillPaid
        ? `Removed${gone ? ` ₹${gone}` : ""} • fee is still fully paid`
        : `Removed${gone ? ` ₹${gone}` : ""} • the student was asked to upload again`,
      ...feeStatusView(user),
    });
  } catch (error) {
    console.error("Remove fee payment error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// =====================================================
// MANAGER: one student's fee month by month (3-dots → "Fee history")
// GET /api/fee/student/:id/months
//   → from the month they joined until now (newest first):
//     Dec 2026 💰 ₹2,000 of ₹2,700 (2 screenshots) · Nov ✅ ₹2,700 · Oct ❌ not paid
// =====================================================
const getStudentFeeMonths = async (req, res) => {
  try {
    const id = String(req.params.id || "");
    if (!isValidId(id)) return res.status(400).json({ message: "Valid student id required" });
    const user = await User.findById(id)
      .select(
        "name phone role createdAt lastFeePaymentDate mode onlineSection englishAccess hindiAccess isDropout feeStatus feePaymentStatus feeAmountDue feeAmountPaid feePayments feePaymentScreenshot"
      )
      .lean();
    if (!user || user.role !== "student") return res.status(404).json({ message: "Student not found" });
    const [records, first] = await Promise.all([
      FeeMonth.find({ student: user._id }).lean(),
      FeeMonth.findOne({}).sort({ createdAt: 1 }).select("monthYear").lean(),
    ]);
    const months = feeMonth.monthList(user, records);
    res.status(200).json({
      success: true,
      student: { _id: user._id, name: user.name || "", phone: user.phone || "", joinedAt: user.createdAt || null },
      // months before this are "no record" (fee history started then)
      trackingSince: first ? feeMonth.labelOf(first.monthYear) : feeMonth.labelOf(monthKey()),
      summary: feeMonth.summaryOf(months),
      months,
    });
  } catch (error) {
    console.error("Student fee months error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

module.exports = {
  getFeeHistoryMonth,
  removeFeePayment,
  getStudentFeeMonths,
  getFeeOverview,
  sendFeeMessage,
  uploadFeeScreenshot,
  getMyFeeStatus,
  deleteMyFeeScreenshot,
  verifyFeePayment,
  getPendingFeeSubmissions,
  getAllFeeHistory,
  _internal: { feeLanguageOf, withLanguage, balanceOf, classInfo, uploadState, pendingOf },
};
