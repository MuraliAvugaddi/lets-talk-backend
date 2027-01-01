// =====================================================
// 🕐 TRAINER PERMISSIONS + 🌴 LEAVES
//
// TRAINER (trainer app → My permissions)
//   POST /api/trainer/permissions            { reason, fromTime:"17:00", hours:1 }  ask for permission
//   GET  /api/trainer/permissions?month=YYYY-MM   my open request + this month + totals
//   POST /api/trainer/permissions/:id/cancel      cancel my request (before the manager logs me out)
//
// MANAGER (admin app → Permissions & leaves)
//   GET  /api/admin/permissions/live         waiting requests, who is OUT now, today's leaves
//   POST /api/admin/permissions/:id/approve
//   POST /api/admin/permissions/:id/reject   { note }
//   POST /api/admin/permissions/:id/out      { time?:"17:00" }  logout time (default now)
//   POST /api/admin/permissions/:id/back     { time?:"18:20" }  login time → minutes counted
//   POST /api/admin/permissions/give         { userId, reason, fromTime, outNow? }  trainer asked by phone
//   POST /api/admin/leaves                   { userId, from:"DD-MM-YYYY", to?, reason, half?:"morning"|"afternoon" }
//   DELETE /api/admin/permissions/:id        remove a wrong entry
//   GET  /api/admin/permissions/report?month=YYYY-MM[&userId=]  per trainer: hours + leave days, day by day
//
// Every change → socket "permission_update" to the trainer + admin_room (screens refresh).
// =====================================================
const mongoose = require("mongoose");
const User = require("../../Models/users");
const TrainerLeave = require("../../Models/trainerLeave");
const { dateKey, normalizeDateKey, istParts } = require("../../utils/time");

const OPEN = ["requested", "approved", "out"];
const pad = (n) => String(n).padStart(2, "0");
const isId = (v) => mongoose.Types.ObjectId.isValid(String(v || ""));

/** "5:00 pm" / "17:00" / "5 PM" → "17:00" (null if not a time) */
const cleanTime = (v) => {
  const s = String(v || "").trim().toLowerCase();
  const m = s.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
  if (!m) return null;
  let h = Number(m[1]);
  const mi = Number(m[2] || 0);
  if (m[3] === "pm" && h < 12) h += 12;
  if (m[3] === "am" && h === 12) h = 0;
  if (h > 23 || mi > 59) return null;
  return `${pad(h)}:${pad(mi)}`;
};

/** "DD-MM-YYYY" + "17:00" (India time) → Date */
const atIST = (key, hhmm) => {
  const [d, m, y] = key.split("-").map(Number);
  const [h, mi] = hhmm.split(":").map(Number);
  return new Date(Date.UTC(y, m - 1, d, h, mi) - 330 * 60000);
};

const monthOf = (key) => `${key.slice(6, 10)}-${key.slice(3, 5)}`;
const thisMonth = () => {
  const p = istParts();
  return `${p.year}-${pad(p.month)}`;
};
const cleanMonth = (v) => (/^\d{4}-\d{2}$/.test(String(v || "")) ? String(v) : thisMonth());

/** "17:00" → "5:00 PM" */
const label12 = (hhmm) => {
  if (!hhmm) return "";
  const [h, m] = hhmm.split(":").map(Number);
  return `${h % 12 || 12}:${pad(m)} ${h < 12 ? "AM" : "PM"}`;
};
const clockOf = (date) => {
  if (!date) return "";
  const p = istParts(date);
  return label12(`${pad(p.hour)}:${pad(p.minute)}`);
};
const hoursText = (mins) => {
  const h = Math.floor(mins / 60);
  const m = Math.round(mins % 60);
  return h && m ? `${h}h ${m}m` : h ? `${h}h` : `${m}m`;
};

/** minutes out (a person still OUT counts until now) */
const minutesOf = (r, now = new Date()) => {
  if (r.kind !== "permission") return 0;
  if (r.status === "done") return r.minutes || 0;
  if (r.status === "out" && r.outAt) return Math.max(0, Math.round((now - new Date(r.outAt)) / 60000));
  return 0;
};

const row = (r, now = new Date()) => {
  const minutes = minutesOf(r, now);
  return {
    _id: r._id,
    userId: r.userId && r.userId._id ? r.userId._id : r.userId,
    name: r.userId && r.userId.name ? r.userId.name : undefined,
    stage: r.userId && r.userId.teacherStage ? r.userId.teacherStage : undefined,
    mode: r.userId && r.userId.mode ? r.userId.mode : undefined,
    language: r.userId && r.userId.language ? r.userId.language : undefined,
    kind: r.kind,
    date: r.date,
    reason: r.reason || "",
    status: r.status,
    fromTime: r.fromTime || "",
    fromLabel: label12(r.fromTime),
    hours: r.hours || 0,
    outAt: r.outAt,
    backAt: r.backAt,
    outLabel: clockOf(r.outAt),
    backLabel: clockOf(r.backAt),
    minutes,
    timeText: minutes ? hoursText(minutes) : "",
    days: r.days || 0,
    half: r.half || "",
    note: r.note || "",
    byName: r.byName || "",
    createdByName: r.createdByName || "",
    createdByRole: r.createdByRole || "",
    approvedByName: r.approvedByName || "",
  };
};

const totalsOf = (rows, now = new Date()) => {
  const t = { permissionMinutes: 0, permissions: 0, leaveDays: 0, leaves: 0 };
  for (const r of rows) {
    if (r.kind === "permission" && (r.status === "done" || r.status === "out")) {
      t.permissionMinutes += minutesOf(r, now);
      t.permissions++;
    }
    if (r.kind === "leave" && r.status === "approved") {
      t.leaveDays += r.days || 0;
      t.leaves++;
    }
  }
  t.permissionText = t.permissionMinutes ? hoursText(t.permissionMinutes) : "0h";
  return t;
};

const emit = (req, userId) => {
  if (!req.io) return;
  req.io.to(String(userId)).emit("permission_update", { at: Date.now() });
  req.io.to("admin_room").emit("permission_update", { userId: String(userId) });
};

const trainerOnly = (u) => u && u.role === "teacher";
const WHO = "name teacherStage mode language teacherSection role";

// ───────────────────────── TRAINER ─────────────────────────

const requestPermission = async (req, res, next) => {
  try {
    const reason = String(req.body.reason || "").trim().slice(0, 300);
    const fromTime = cleanTime(req.body.fromTime);
    const hours = Math.min(12, Math.max(0, Number(req.body.hours) || 0));
    if (!reason) return res.status(400).json({ message: "Write why you need permission" });
    if (!fromTime) return res.status(400).json({ message: "Pick the time you want to go (e.g. 5:00 PM)" });
    const open = await TrainerLeave.findOne({ userId: req.user._id, kind: "permission", status: { $in: OPEN } }).lean();
    if (open) return res.status(409).json({ message: "You already have a permission open. Finish or cancel it first." });
    const today = dateKey();
    const r = await TrainerLeave.create({
      userId: req.user._id,
      kind: "permission",
      date: today,
      month: monthOf(today),
      reason,
      fromTime,
      hours,
      status: "requested",
      createdByName: req.user.name || "",
      createdByRole: "trainer", // asked in the trainer app
    });
    emit(req, req.user._id);
    res.status(201).json({ message: "Sent to the manager ✅", permission: row(r) });
  } catch (e) {
    next(e);
  }
};

const mine = async (req, res, next) => {
  try {
    const month = cleanMonth(req.query.month);
    const now = new Date();
    const [rows, open, leaveToday] = await Promise.all([
      TrainerLeave.find({ userId: req.user._id, month, status: { $nin: ["cancelled"] } }).sort({ date: -1, createdAt: -1 }).lean(),
      TrainerLeave.findOne({ userId: req.user._id, kind: "permission", status: { $in: OPEN } }).sort({ createdAt: -1 }).lean(),
      TrainerLeave.findOne({ userId: req.user._id, kind: "leave", status: "approved", date: dateKey() }).lean(),
    ]);
    res.json({
      month,
      open: open ? row(open, now) : null,
      leaveToday: leaveToday ? row(leaveToday, now) : null,
      totals: totalsOf(rows, now),
      rows: rows.map((r) => row(r, now)),
    });
  } catch (e) {
    next(e);
  }
};

const cancelMine = async (req, res, next) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ message: "Bad id" });
    const r = await TrainerLeave.findOne({ _id: req.params.id, userId: req.user._id });
    if (!r) return res.status(404).json({ message: "Not found" });
    if (!["requested", "approved"].includes(r.status))
      return res.status(400).json({ message: "The manager already logged you out — ask the manager" });
    r.status = "cancelled";
    await r.save();
    emit(req, req.user._id);
    res.json({ message: "Cancelled", permission: row(r) });
  } catch (e) {
    next(e);
  }
};

// ───────────────────────── MANAGER ─────────────────────────

const live = async (req, res, next) => {
  try {
    const now = new Date();
    const [open, leaves] = await Promise.all([
      TrainerLeave.find({ kind: "permission", status: { $in: OPEN } }).populate("userId", WHO).sort({ createdAt: 1 }).lean(),
      TrainerLeave.find({ kind: "leave", status: "approved", date: dateKey() }).populate("userId", WHO).lean(),
    ]);
    const rows = open.map((r) => row(r, now));
    res.json({
      requested: rows.filter((r) => r.status === "requested"),
      approved: rows.filter((r) => r.status === "approved"),
      out: rows.filter((r) => r.status === "out"),
      leavesToday: leaves.map((r) => row(r, now)),
    });
  } catch (e) {
    next(e);
  }
};

const load = async (req, res) => {
  if (!isId(req.params.id)) {
    res.status(400).json({ message: "Bad id" });
    return null;
  }
  const r = await TrainerLeave.findById(req.params.id);
  if (!r) res.status(404).json({ message: "Not found" });
  return r;
};

const approve = async (req, res, next) => {
  try {
    const r = await load(req, res);
    if (!r) return;
    if (r.status !== "requested") return res.status(400).json({ message: "Already handled" });
    r.status = "approved";
    r.byName = req.user.name || "";
    r.approvedByName = req.user.name || "";
    await r.save();
    emit(req, r.userId);
    res.json({ message: "Approved ✅", permission: row(r) });
  } catch (e) {
    next(e);
  }
};

const reject = async (req, res, next) => {
  try {
    const r = await load(req, res);
    if (!r) return;
    if (!["requested", "approved"].includes(r.status)) return res.status(400).json({ message: "Can't reject now" });
    r.status = "rejected";
    r.note = String(req.body.note || "").trim().slice(0, 200);
    r.byName = req.user.name || "";
    await r.save();
    emit(req, r.userId);
    res.json({ message: "Rejected", permission: row(r) });
  } catch (e) {
    next(e);
  }
};

/** time from the body on today's date, or now */
const whenFrom = (body) => {
  const t = cleanTime(body && body.time);
  return t ? atIST(dateKey(), t) : new Date();
};

const markOut = async (req, res, next) => {
  try {
    const r = await load(req, res);
    if (!r) return;
    if (!["requested", "approved"].includes(r.status)) return res.status(400).json({ message: "Already logged out" });
    r.outAt = whenFrom(req.body);
    if (!r.approvedByName) r.approvedByName = req.user.name || ""; // logged out straight away = said yes
    r.date = dateKey(r.outAt);
    r.month = monthOf(r.date);
    r.status = "out";
    r.byName = req.user.name || "";
    await r.save();
    emit(req, r.userId);
    res.json({ message: `Logged out at ${clockOf(r.outAt)}`, permission: row(r) });
  } catch (e) {
    next(e);
  }
};

const markBack = async (req, res, next) => {
  try {
    const r = await load(req, res);
    if (!r) return;
    if (r.status !== "out") return res.status(400).json({ message: "Log out first" });
    const back = whenFrom(req.body);
    if (back < r.outAt) return res.status(400).json({ message: `Login time must be after ${clockOf(r.outAt)}` });
    r.backAt = back;
    r.minutes = Math.round((back - r.outAt) / 60000);
    r.status = "done";
    r.byName = req.user.name || "";
    await r.save();
    emit(req, r.userId);
    res.json({ message: `Back at ${clockOf(back)} • ${hoursText(r.minutes)} permission`, permission: row(r) });
  } catch (e) {
    next(e);
  }
};

const give = async (req, res, next) => {
  try {
    if (!isId(req.body.userId)) return res.status(400).json({ message: "Pick a trainer" });
    const u = await User.findById(req.body.userId).select("role name").lean();
    if (!trainerOnly(u)) return res.status(404).json({ message: "Trainer not found" });
    const reason = String(req.body.reason || "").trim().slice(0, 300);
    if (!reason) return res.status(400).json({ message: "Write the reason" });
    const open = await TrainerLeave.findOne({ userId: u._id, kind: "permission", status: { $in: OPEN } }).lean();
    if (open) return res.status(409).json({ message: `${u.name} already has a permission open` });
    const fromTime = cleanTime(req.body.fromTime) || "";
    const outNow = req.body.outNow === true || req.body.outNow === "true";
    const outAt = outNow ? whenFrom({ time: req.body.fromTime }) : null;
    const today = dateKey(outAt || new Date());
    const r = await TrainerLeave.create({
      userId: u._id,
      kind: "permission",
      date: today,
      month: monthOf(today),
      reason,
      fromTime,
      hours: Math.min(12, Math.max(0, Number(req.body.hours) || 0)),
      status: outNow ? "out" : "approved",
      outAt,
      byName: req.user.name || "",
      createdByName: req.user.name || "", // 👔 manager gave it (trainer asked by phone)
      createdByRole: "manager",
      approvedByName: req.user.name || "",
    });
    emit(req, u._id);
    res.status(201).json({ message: outNow ? `${u.name} logged out` : "Permission given ✅", permission: row(r) });
  } catch (e) {
    next(e);
  }
};

const addLeave = async (req, res, next) => {
  try {
    if (!isId(req.body.userId)) return res.status(400).json({ message: "Pick a trainer" });
    const u = await User.findById(req.body.userId).select("role name").lean();
    if (!trainerOnly(u)) return res.status(404).json({ message: "Trainer not found" });
    const from = normalizeDateKey(req.body.from);
    const to = normalizeDateKey(req.body.to) || from;
    if (!from) return res.status(400).json({ message: "Pick the leave date" });
    // half day only for a single date
    const half = from === to && ["morning", "afternoon"].includes(req.body.half) ? req.body.half : "";
    const reason = String(req.body.reason || "").trim().slice(0, 300);
    const toUtc = (k) => {
      const [d, m, y] = k.split("-").map(Number);
      return Date.UTC(y, m - 1, d);
    };
    const start = toUtc(from);
    const end = toUtc(to);
    if (end < start) return res.status(400).json({ message: "'To' date is before 'From' date" });
    if ((end - start) / 86400000 > 31) return res.status(400).json({ message: "Max 31 days at once" });

    const keys = [];
    for (let t = start; t <= end; t += 86400000) {
      const d = new Date(t);
      if (d.getUTCDay() === 0 && start !== end) continue; // Sunday is off anyway
      keys.push(`${pad(d.getUTCDate())}-${pad(d.getUTCMonth() + 1)}-${d.getUTCFullYear()}`);
    }
    for (const k of keys) {
      await TrainerLeave.findOneAndUpdate(
        { userId: u._id, kind: "leave", date: k },
        {
          $set: {
            month: monthOf(k),
            reason,
            status: "approved",
            days: half ? 0.5 : 1,
            half,
            byName: req.user.name || "",
          },
          // 👔 the manager who entered the leave
          $setOnInsert: { createdByName: req.user.name || "", createdByRole: "manager", approvedByName: req.user.name || "" },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
    }
    emit(req, u._id);
    const days = keys.length * (half ? 0.5 : 1);
    res.status(201).json({ message: `Leave saved for ${u.name}: ${days} day${days === 1 ? "" : "s"}`, days });
  } catch (e) {
    next(e);
  }
};

const remove = async (req, res, next) => {
  try {
    const r = await load(req, res);
    if (!r) return;
    await TrainerLeave.deleteOne({ _id: r._id });
    emit(req, r.userId);
    res.json({ message: "Removed" });
  } catch (e) {
    next(e);
  }
};

const report = async (req, res, next) => {
  try {
    const month = cleanMonth(req.query.month);
    const now = new Date();
    const q = { month, status: { $in: ["approved", "out", "done"] } };
    const tq = { role: "teacher" };
    if (isId(req.query.userId)) {
      q.userId = req.query.userId;
      tq._id = req.query.userId;
    }
    const [trainers, rows] = await Promise.all([
      User.find(tq).select(WHO).lean(),
      TrainerLeave.find(q).sort({ date: 1, createdAt: 1 }).lean(),
    ]);
    // permission only counts once the trainer went out
    const counted = rows.filter((r) => r.kind === "leave" || r.status !== "approved");
    const by = new Map();
    for (const r of counted) {
      const k = String(r.userId);
      if (!by.has(k)) by.set(k, []);
      by.get(k).push(r);
    }
    const dayOrder = (k) => k.split("-").reverse().join("");
    const people = trainers.map((t) => {
      const mineRows = by.get(String(t._id)) || [];
      mineRows.sort((a, b) => dayOrder(a.date).localeCompare(dayOrder(b.date)));
      return {
        userId: t._id,
        name: t.name,
        stage: t.teacherStage || "",
        mode: t.mode || "",
        language: t.language || "",
        section: t.teacherSection || "",
        totals: totalsOf(mineRows, now),
        days: mineRows.map((r) => row(r, now)),
      };
    });
    people.sort(
      (a, b) =>
        b.totals.leaveDays - a.totals.leaveDays ||
        b.totals.permissionMinutes - a.totals.permissionMinutes ||
        String(a.name).localeCompare(String(b.name))
    );
    const all = totalsOf(counted, now);
    res.json({ month, totals: all, trainers: people });
  } catch (e) {
    next(e);
  }
};

/**
 * 🧑‍🏫 ONE trainer's permissions + leaves for a range of months (trainer attendance report)
 *   GET /api/admin/permissions/trainer/:id?from=YYYY-MM&to=YYYY-MM   (max 12 months)
 *   → { from, to, totals, months:[{ month, totals }], days:[row…] }
 */
const trainerRange = async (req, res, next) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ message: "Bad trainer id" });
    const to = cleanMonth(req.query.to);
    let from = /^\d{4}-\d{2}$/.test(String(req.query.from || "")) ? String(req.query.from) : to;
    if (from > to) from = to;
    // list the months from → to (at most 12)
    const months = [];
    let [y, m] = from.split("-").map(Number);
    while (months.length < 12) {
      const k = `${y}-${pad(m)}`;
      months.push(k);
      if (k === to) break;
      m++;
      if (m > 12) {
        m = 1;
        y++;
      }
    }
    const now = new Date();
    const rows = await TrainerLeave.find({
      userId: req.params.id,
      month: { $in: months },
      status: { $in: ["approved", "out", "done"] },
    })
      .sort({ date: 1, createdAt: 1 })
      .lean();
    // a permission only counts once the trainer went out
    const counted = rows.filter((r) => r.kind === "leave" || r.status !== "approved");
    const dayOrder = (k) => k.split("-").reverse().join("");
    counted.sort((a, b) => dayOrder(a.date).localeCompare(dayOrder(b.date)));
    res.json({
      from: months[0],
      to: months[months.length - 1],
      totals: totalsOf(counted, now),
      months: months.map((k) => ({ month: k, totals: totalsOf(counted.filter((r) => r.month === k), now) })),
      days: counted.map((r) => row(r, now)),
    });
  } catch (e) {
    next(e);
  }
};

/** leaves on a day: userId → "full" | "morning" | "afternoon" (Trainer Attendance board) */
const leavesOn = async (key) => {
  const rows = await TrainerLeave.find({ kind: "leave", status: "approved", date: key }).select("userId half").lean();
  const m = new Map();
  for (const r of rows) m.set(String(r.userId), r.half || "full");
  return m;
};

/** permissions on a day: userId → [{out, back, minutes, reason, status}] */
const permissionsOn = async (key) => {
  const rows = await TrainerLeave.find({ kind: "permission", date: key, status: { $in: ["out", "done"] } }).lean();
  const m = new Map();
  for (const r of rows) {
    const k = String(r.userId);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(row(r));
  }
  return m;
};

module.exports = {
  trainerRange,
  requestPermission,
  mine,
  cancelMine,
  live,
  approve,
  reject,
  markOut,
  markBack,
  give,
  addLeave,
  remove,
  report,
  leavesOn,
  permissionsOn,
  _internal: { cleanTime, atIST, label12, hoursText, minutesOf, totalsOf, monthOf },
};