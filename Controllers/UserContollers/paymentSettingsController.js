// =====================================================
// 💳 PAYMENT QR + UPI ID (managed from admin → Fee Verification)
//
// Separate for ONLINE and OFFLINE students:
//   qrUrl      → QR image (Cloudinary)
//   upiId      → e.g. letsspeak@ybl  (student can copy it or tap "Pay with UPI app")
//   payeeName  → name shown in the UPI app
//   note       → small line under the QR (optional)
//   🏦 bank     → accountName, accountNumber, ifsc, bankName, branch (optional)
//                (student: "Bank transfer" — copy each line → pay in any bank app)
//
// Student:  GET  /api/fee/payment-info?mode=online|offline
// Admin:    GET  /api/fee/payment-settings
//           PUT  /api/fee/payment-settings/:mode   (multipart: qr image optional, upiId, payeeName, note)
//           DELETE /api/fee/payment-settings/:mode/qr
// =====================================================
const AppConfig = require("../../Models/appConfig");
const { uploadPaymentQr, deleteFromCloudinary } = require("../../utils/cloudinary");

const KEY = "payment_settings";
const MODES = ["online", "offline"];
const EMPTY = {
  qrUrl: "", qrPublicId: "", upiId: "", payeeName: "", note: "",
  accountName: "", accountNumber: "", ifsc: "", bankName: "", branch: "",
  updatedAt: null, updatedByName: "",
};

// 🏦 account number: 6–20 digits • IFSC: 4 letters + 0 + 6 letters/digits (e.g. HDFC0001234)
const ACC_RE = /^[0-9]{6,20}$/;
const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;

// name@bank  (letters, numbers, dot, dash, underscore)
const UPI_RE = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9.-]{1,64}$/;

const str = (v, max) => String(v ?? "").trim().slice(0, max);
const modeOf = (v) => {
  const m = String(v || "").trim().toLowerCase();
  return MODES.includes(m) ? m : "";
};

const load = async () => {
  const doc = await AppConfig.findOne({ key: KEY }).lean();
  const v = (doc && doc.value) || {};
  return { online: { ...EMPTY, ...(v.online || {}) }, offline: { ...EMPTY, ...(v.offline || {}) } };
};

const save = async (all, byName) =>
  AppConfig.findOneAndUpdate(
    { key: KEY },
    { $set: { value: all, updatedByName: byName || "" } },
    { upsert: true, returnDocument: "after" }
  );

// what the student app gets (no Cloudinary ids)
const publicView = (s) => ({
  qrUrl: s.qrUrl || "",
  upiId: s.upiId || "",
  payeeName: s.payeeName || "",
  note: s.note || "",
  accountName: s.accountName || "",
  accountNumber: s.accountNumber || "",
  ifsc: s.ifsc || "",
  bankName: s.bankName || "",
  branch: s.branch || "",
  updatedAt: s.updatedAt || null,
});

const tellApps = (req) => {
  if (req.io) req.io.to("admin_room").emit("payment_settings_updated", {});
};

// STUDENT ------------------------------------------------------------
const getPaymentInfo = async (req, res) => {
  try {
    const mode = modeOf(req.query.mode) || modeOf(req.user && req.user.mode) || "online";
    const all = await load();
    res.set("Cache-Control", "no-store");
    return res.json({ mode, ...publicView(all[mode]) });
  } catch (e) {
    console.error("payment-info error:", e.message);
    return res.status(500).json({ message: "Could not load payment details" });
  }
};

// ADMIN --------------------------------------------------------------
const getPaymentSettings = async (req, res) => {
  try {
    const all = await load();
    return res.json({
      online: { ...publicView(all.online), updatedByName: all.online.updatedByName || "" },
      offline: { ...publicView(all.offline), updatedByName: all.offline.updatedByName || "" },
    });
  } catch (e) {
    return res.status(500).json({ message: "Could not load payment settings" });
  }
};

const updatePaymentSettings = async (req, res) => {
  try {
    const mode = modeOf(req.params.mode);
    if (!mode) return res.status(400).json({ message: "Mode must be online or offline" });

    const all = await load();
    const cur = { ...all[mode] };
    const body = req.body || {};

    if (body.upiId !== undefined) {
      const upi = str(body.upiId, 120).replace(/\s+/g, "");
      if (upi && !UPI_RE.test(upi)) {
        return res.status(400).json({ message: "UPI ID looks wrong. Example: letsspeak@ybl" });
      }
      cur.upiId = upi;
    }
    if (body.payeeName !== undefined) cur.payeeName = str(body.payeeName, 60);
    if (body.note !== undefined) cur.note = str(body.note, 120);

    // 🏦 bank account (all optional; empty = not shown to students)
    if (body.accountNumber !== undefined) {
      const acc = str(body.accountNumber, 30).replace(/[\s-]+/g, "");
      if (acc && !ACC_RE.test(acc)) {
        return res.status(400).json({ message: "Account number should be 6–20 digits" });
      }
      cur.accountNumber = acc;
    }
    if (body.ifsc !== undefined) {
      const ifsc = str(body.ifsc, 20).replace(/\s+/g, "").toUpperCase();
      if (ifsc && !IFSC_RE.test(ifsc)) {
        return res.status(400).json({ message: "IFSC looks wrong. Example: HDFC0001234" });
      }
      cur.ifsc = ifsc;
    }
    if (body.accountName !== undefined) cur.accountName = str(body.accountName, 80);
    if (body.bankName !== undefined) cur.bankName = str(body.bankName, 60);
    if (body.branch !== undefined) cur.branch = str(body.branch, 60);
    if (cur.accountNumber && !cur.ifsc) {
      return res.status(400).json({ message: "Please enter the IFSC code with the account number" });
    }

    let oldPublicId = "";
    if (req.file) {
      const up = await uploadPaymentQr(req.file.buffer);
      oldPublicId = cur.qrPublicId;
      cur.qrUrl = up.url;
      cur.qrPublicId = up.publicId;
    }

    const byName = (req.user && req.user.name) || "";
    cur.updatedAt = new Date();
    cur.updatedByName = byName;
    all[mode] = cur;
    await save(all, byName);
    if (oldPublicId && oldPublicId !== cur.qrPublicId) deleteFromCloudinary(oldPublicId);

    tellApps(req);
    return res.json({ message: `${mode === "online" ? "Online" : "Offline"} payment details saved`, mode, ...publicView(cur), updatedByName: byName });
  } catch (e) {
    console.error("payment-settings save error:", e.message);
    return res.status(500).json({ message: "Could not save payment settings" });
  }
};

const deletePaymentQr = async (req, res) => {
  try {
    const mode = modeOf(req.params.mode);
    if (!mode) return res.status(400).json({ message: "Mode must be online or offline" });
    const all = await load();
    const cur = { ...all[mode] };
    const old = cur.qrPublicId;
    cur.qrUrl = "";
    cur.qrPublicId = "";
    cur.updatedAt = new Date();
    cur.updatedByName = (req.user && req.user.name) || "";
    all[mode] = cur;
    await save(all, cur.updatedByName);
    if (old) deleteFromCloudinary(old);
    tellApps(req);
    return res.json({ message: "QR removed", mode, ...publicView(cur) });
  } catch (e) {
    return res.status(500).json({ message: "Could not remove QR" });
  }
};

module.exports = { getPaymentInfo, getPaymentSettings, updatePaymentSettings, deletePaymentQr, UPI_RE, ACC_RE, IFSC_RE };
