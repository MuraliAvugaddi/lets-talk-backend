// =====================================================================
// 📅 FEE MONTHS — every student's fee, month by month
//
//   saveMonth(user)          → this month's fee of one student (after approve / reject / mark paid)
//   archiveMonth("11-2026")  → every student, on the 1st just before the monthly reset
//   monthList(user, records) → join month … this month, newest first (for the 3-dots "Fee history")
//   reportRows(records)      → a past month in the same shape as /fee/overview (month report)
//
// This month always comes LIVE from the user record (it changes all month).
// Past months come from the FeeMonth collection. Months before this feature
// existed have no record → "no_record" (or "paid_old" when the last approved
// payment date falls in that month).
// =====================================================================
const FeeMonth = require("../Models/feeMonth");
const { monthKey } = require("./time");

const STAGES = ["stage1", "stage2", "stage3", "stage4", "stage5", "stage6", "stage7"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MAX_MONTHS = 36; // 3 years is plenty on one screen

const money = (v) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n > 0 ? n : 0;
};

const stagesOn = (m) => {
  const o = m && typeof m.toObject === "function" ? m.toObject() : m || {};
  return STAGES.filter((k) => o[k] === true).map((k) => Number(k.replace("stage", "")));
};

const classOf = (u) => {
  const englishStages = stagesOn(u.englishAccess);
  const sec = String(u.onlineSection || "").trim().toUpperCase();
  const mode = String(u.mode || "online").toLowerCase() === "offline" ? "offline" : "online";
  return {
    mode,
    englishStages,
    hindiStages: stagesOn(u.hindiAccess),
    stream: mode === "online" && englishStages.length && /^[A-E]$/.test(sec) ? sec : "",
  };
};

/** fee state of the user record right now */
const statusOf = (u) => {
  if (u.isDropout) return "paused";
  if (u.feeStatus === "paid" || u.feePaymentStatus === "verified") return "paid";
  if (u.feePaymentStatus === "pending_verification") return "pending";
  if (u.feePaymentStatus === "partial" || money(u.feeAmountPaid) > 0) return "partial";
  if (u.feePaymentStatus === "rejected") return "rejected";
  return "not_paid";
};

const paymentsOf = (u) =>
  (u.feePayments || []).map((p) => ({
    amount: money(p.amount),
    language: p.language || "",
    screenshot: p.screenshot || "",
    at: p.at || null,
    byName: p.byName || "",
  }));

/** one FeeMonth document (without _id) from the user record */
const rowFromUser = (u, monthYear = monthKey()) => ({
  student: u._id,
  monthYear,
  status: statusOf(u),
  amountDue: money(u.feeAmountDue),
  amountPaid: money(u.feeAmountPaid),
  payments: paymentsOf(u),
  screenshot: u.feePaymentScreenshot || "",
  name: u.name || "",
  phone: u.phone || "",
  ...classOf(u),
});

const FIELDS =
  "name phone mode onlineSection englishAccess hindiAccess isDropout feeStatus feePaymentStatus feeAmountDue feeAmountPaid feePayments feePaymentScreenshot";

// no database connection (tests, server starting) → skip instead of waiting 10 s
const dbReady = () => require("mongoose").connection.readyState === 1;

/** save this month's fee of one student (never throws — history must not break a payment) */
const saveMonth = async (u, monthYear = monthKey()) => {
  try {
    if (!u || !u._id || (u.role && u.role !== "student")) return;
    if (!module.exports._ready()) return;
    const row = rowFromUser(u, monthYear);
    await FeeMonth.updateOne({ student: u._id, monthYear }, { $set: row }, { upsert: true });
  } catch (e) {
    console.error("fee month save:", e.message);
  }
};

/** every student's fee of [monthYear] (1st of the month, before the reset). Returns how many. */
const archiveMonth = async (monthYear) => {
  const User = require("../Models/users");
  let ops = [];
  let saved = 0;
  const flush = async () => {
    if (!ops.length) return;
    await FeeMonth.bulkWrite(ops, { ordered: false });
    saved += ops.length;
    ops = [];
  };
  const cursor = User.find({ role: "student" }).select(FIELDS).lean().cursor();
  for await (const u of cursor) {
    ops.push({ updateOne: { filter: { student: u._id, monthYear }, update: { $set: rowFromUser(u, monthYear) }, upsert: true } });
    if (ops.length >= 500) await flush();
  }
  await flush();
  return saved;
};

// ---------------------------------------------------------------------
// months
// ---------------------------------------------------------------------
const parseKey = (k) => {
  const m = /^(\d{2})-(\d{4})$/.exec(String(k || ""));
  if (!m) return null;
  const month = Number(m[1]);
  if (month < 1 || month > 12) return null;
  return Number(m[2]) * 12 + (month - 1); // months since year 0 → easy to compare
};
const keyOf = (n) => `${String((n % 12) + 1).padStart(2, "0")}-${Math.floor(n / 12)}`;
const labelOf = (k) => {
  const n = parseKey(k);
  return n === null ? String(k) : `${MONTHS[n % 12]} ${Math.floor(n / 12)}`;
};
const isMonthKey = (k) => parseKey(k) !== null;

/**
 * Join month → this month, newest first.
 * [records] = this student's FeeMonth documents. This month is always live.
 */
const monthList = (u, records = [], now = new Date()) => {
  const current = parseKey(monthKey(now));
  const joined = parseKey(monthKey(u.createdAt ? new Date(u.createdAt) : now));
  const first = Math.max(Math.min(joined ?? current, current), current - (MAX_MONTHS - 1));
  const byKey = new Map(records.map((r) => [r.monthYear, r]));
  const oldPaidKey = u.lastFeePaymentDate ? monthKey(new Date(u.lastFeePaymentDate)) : "";

  const out = [];
  for (let n = current; n >= first; n--) {
    const key = keyOf(n);
    if (n === current) {
      const live = rowFromUser(u, key);
      out.push({ ...live, student: undefined, label: labelOf(key), current: true });
      continue;
    }
    const r = byKey.get(key);
    if (r) {
      out.push({
        monthYear: key,
        label: labelOf(key),
        status: r.status || "not_paid",
        amountDue: money(r.amountDue),
        amountPaid: money(r.amountPaid),
        payments: (r.payments || []).map((p) => ({ ...p, amount: money(p.amount) })),
        screenshot: r.screenshot || "",
        current: false,
      });
    } else {
      out.push({
        monthYear: key,
        label: labelOf(key),
        // no record (before fee history was saved) — but we know a payment was approved that month
        status: key === oldPaidKey ? "paid_old" : "no_record",
        amountDue: 0,
        amountPaid: 0,
        payments: [],
        screenshot: "",
        current: false,
      });
    }
  }
  return out.map(({ student, ...m }) => m);
};

const summaryOf = (months) => {
  const s = { total: months.length, paid: 0, partial: 0, pending: 0, notPaid: 0, noRecord: 0, paused: 0, amountPaid: 0 };
  for (const m of months) {
    s.amountPaid += money(m.amountPaid);
    if (m.status === "paid" || m.status === "paid_old") s.paid++;
    else if (m.status === "partial") s.partial++;
    else if (m.status === "pending") s.pending++;
    else if (m.status === "paused") s.paused++;
    else if (m.status === "no_record") s.noRecord++;
    else s.notPaid++; // not_paid + rejected
  }
  return s;
};

// past month → same shape as the live /fee/overview rows
const UPLOAD_OF = { paid: "paid", partial: "partial", pending: "pending", rejected: "rejected", not_paid: "not_uploaded" };
const reportRows = (records) =>
  records
    .filter((r) => r.status !== "paused")
    .map((r) => ({
      _id: r.student,
      name: r.name || "",
      phone: r.phone || "",
      countryCode: "",
      phoneNational: "",
      mode: r.mode || "online",
      englishStages: r.englishStages || [],
      hindiStages: r.hindiStages || [],
      stream: r.stream || "",
      upload: UPLOAD_OF[r.status] || "not_uploaded",
      feeAmountPaid: money(r.amountPaid),
      feeAmountDue: money(r.amountDue),
      feeBalance: Math.max(money(r.amountDue) - money(r.amountPaid), 0),
      feeSubmittedAt: null,
    }))
    .filter((r) => r.englishStages.length || r.hindiStages.length);

module.exports = {
  _ready: dbReady, // tests replace this
  saveMonth,
  archiveMonth,
  monthList,
  summaryOf,
  reportRows,
  rowFromUser,
  statusOf,
  labelOf,
  isMonthKey,
  parseKey,
};
