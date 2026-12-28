// =====================================================
// 🗂️ OFFICE STAFF ATTENDANCE  (admin panel people mark their own attendance)
//
//   POST /api/staff/attendance/mark          → today's attendance (no location)
//        on time (office start + grace) = Present, later = Late
//   GET  /api/staff/attendance/me?month=YYYY-MM   → my days this month + today
//   GET  /api/staff/attendance?date=DD-MM-YYYY    → (owner/manager) every office person today
//   GET  /api/staff/attendance/month?month=YYYY-MM → (owner/manager) every office person, whole month
//   PUT  /api/staff/attendance/settings  { startTime: "09:30", graceMinutes: 10 }  (owner/manager)
//
// Who: owner (admin), manager, accountant, quality check. Trainers keep their own
// check-in with location in the trainer app — this is only for office staff.
// =====================================================
const User = require("../../Models/users");
const StaffAttendance = require("../../Models/staffAttendance");
const AppConfig = require("../../Models/appConfig");
const { PANEL_ROLES, ADMIN_ROLES } = require("../../utils/normalize");
const { dateKey, istParts } = require("../../utils/time");

const KEY = "staff_attendance";
const DEFAULTS = { startTime: "09:30", graceMinutes: 10 };
const pad = (n) => String(n).padStart(2, "0");
const ROLE_NAMES = { admin: "Owner", manager: "Manager", mentor: "Mentor", accountant: "Accounts", quality: "Quality check" };

const cleanTime = (v) => {
  const m = String(v || "").trim().match(/^(\d{1,2}):(\d{2})\s*(am|pm)?$/i);
  if (!m) return "";
  let h = Number(m[1]);
  const min = Number(m[2]);
  const ap = (m[3] || "").toLowerCase();
  if (ap === "pm" && h < 12) h += 12;
  if (ap === "am" && h === 12) h = 0;
  if (h > 23 || min > 59) return "";
  return `${pad(h)}:${pad(min)}`;
};
const toMinutes = (hhmm) => {
  const [h, m] = String(hhmm).split(":").map(Number);
  return h * 60 + m;
};
/** "09:30" → "9:30 AM" */
const label = (hhmm) => {
  const [h, m] = String(hhmm).split(":").map(Number);
  return `${h % 12 === 0 ? 12 : h % 12}:${pad(m)} ${h < 12 ? "AM" : "PM"}`;
};

const settings = async () => {
  const row = await AppConfig.findOne({ key: KEY }).lean();
  const v = (row && row.value) || {};
  return {
    startTime: cleanTime(v.startTime) || DEFAULTS.startTime,
    graceMinutes: Number.isFinite(Number(v.graceMinutes)) ? Math.max(0, Math.min(120, Math.round(Number(v.graceMinutes)))) : DEFAULTS.graceMinutes,
  };
};

/** Present / Late for a check-in at [now] */
const statusAt = (now, s) => {
  const p = istParts(now);
  const late = p.hour * 60 + p.minute - toMinutes(s.startTime);
  return late > s.graceMinutes ? { status: "Late", lateByMinutes: late } : { status: "Present", lateByMinutes: 0 };
};

const publicSettings = (s) => ({ ...s, startLabel: label(s.startTime), onTimeUntil: label(`${pad(Math.floor((toMinutes(s.startTime) + s.graceMinutes) / 60) % 24)}:${pad((toMinutes(s.startTime) + s.graceMinutes) % 60)}`) });
const row = (r) => ({
  date: r.date,
  status: r.status,
  lateByMinutes: r.lateByMinutes || 0,
  markedAt: r.markedAt,
  time: (() => {
    const p = istParts(r.markedAt);
    return label(`${pad(p.hour)}:${pad(p.minute)}`);
  })(),
});

// POST /api/staff/attendance/mark
const markMine = async (req, res) => {
  try {
    const u = req.user;
    if (!u || !PANEL_ROLES.includes(u.role)) return res.status(403).json({ message: "Only office staff mark attendance here." });
    const now = new Date();
    const date = dateKey(now);
    const p = istParts(now);
    const existing = await StaffAttendance.findOne({ userId: u._id, date }).lean();
    if (existing) {
      return res.status(200).json({ success: true, already: true, message: `Already marked ${existing.status} at ${row(existing).time}`, today: row(existing) });
    }
    const s = await settings();
    const { status, lateByMinutes } = statusAt(now, s);
    const doc = await StaffAttendance.findOneAndUpdate(
      { userId: u._id, date },
      {
        $setOnInsert: {
          userId: u._id,
          name: u.name || "",
          role: u.role,
          date,
          month: `${p.year}-${pad(p.month)}`,
          markedAt: now,
          status,
          lateByMinutes,
          startTime: s.startTime,
        },
      },
      { upsert: true, returnDocument: "after" }
    ).lean();
    res.status(200).json({
      success: true,
      message: status === "Present" ? "✅ Marked Present — on time" : `⏰ Marked Late — ${lateByMinutes} min after ${label(s.startTime)}`,
      today: row(doc),
    });
  } catch (e) {
    if (e && e.code === 11000) return res.status(200).json({ success: true, already: true, message: "Already marked today" });
    console.error("Staff attendance mark error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// GET /api/staff/attendance/me?month=YYYY-MM
const mine = async (req, res) => {
  try {
    const u = req.user;
    const p = istParts();
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month || "")) ? String(req.query.month) : `${p.year}-${pad(p.month)}`;
    const [rows, today, s] = await Promise.all([
      StaffAttendance.find({ userId: u._id, month }).sort({ markedAt: -1 }).lean(),
      StaffAttendance.findOne({ userId: u._id, date: dateKey() }).lean(),
      settings(),
    ]);
    res.set("Cache-Control", "no-store");
    res.status(200).json({
      success: true,
      month,
      today: today ? row(today) : null,
      settings: publicSettings(s),
      days: rows.map(row),
      workDays: workDaysOf(month),
      present: rows.filter((r) => r.status === "Present").length,
      late: rows.filter((r) => r.status === "Late").length,
    });
  } catch (e) {
    console.error("Staff attendance me error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

/** working days of a month (Mon–Sat), only up to today for the running month → ["DD-MM-YYYY", …] */
const workDaysOf = (month) => {
  const [y, m] = month.split("-").map(Number);
  const p = istParts();
  const nowKey = p.year * 100 + p.month;
  if (y * 100 + m > nowKey) return [];
  const last = y * 100 + m === nowKey ? p.day : new Date(Date.UTC(y, m, 0)).getUTCDate();
  const out = [];
  for (let d = 1; d <= last; d++) {
    if (new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 0) continue; // Sunday off
    out.push(`${pad(d)}-${pad(m)}-${y}`);
  }
  return out;
};

// GET /api/staff/attendance/month?month=YYYY-MM   (owner / manager) → every office person, whole month
const teamMonth = async (req, res) => {
  try {
    const p = istParts();
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month || "")) ? String(req.query.month) : `${p.year}-${pad(p.month)}`;
    const [staff, rows] = await Promise.all([
      User.find({ role: { $in: PANEL_ROLES } }).select("name role").lean(),
      StaffAttendance.find({ month }).lean(),
    ]);
    const work = workDaysOf(month);
    const today = dateKey();
    const byUser = new Map();
    for (const r of rows) {
      const k = String(r.userId);
      if (!byUser.has(k)) byUser.set(k, {});
      byUser.get(k)[r.date] = { status: r.status, time: row(r).time, lateByMinutes: r.lateByMinutes || 0 };
    }
    const people = staff
      .map((x) => {
        const days = byUser.get(String(x._id)) || {};
        const present = Object.values(days).filter((d) => d.status === "Present").length;
        const late = Object.values(days).filter((d) => d.status === "Late").length;
        // today is not "absent" yet — the day is still running
        const absent = work.filter((k) => !days[k] && k !== today).length;
        const counted = present + late + absent;
        return {
          userId: String(x._id),
          name: x.name || "Staff",
          role: x.role,
          roleName: ROLE_NAMES[x.role] || x.role,
          present,
          late,
          absent,
          percent: counted ? Math.round(((present + late) / counted) * 100) : null,
          onTimePercent: counted ? Math.round((present / counted) * 100) : null,
          lateMinutes: Object.values(days).reduce((n, d) => n + (d.lateByMinutes || 0), 0),
          days,
        };
      })
      .sort((a, b) => (a.percent ?? 101) - (b.percent ?? 101) || a.name.localeCompare(b.name));
    res.set("Cache-Control", "no-store");
    res.status(200).json({
      success: true,
      month,
      today,
      workDays: work,
      totals: {
        people: people.length,
        present: people.reduce((n, x) => n + x.present, 0),
        late: people.reduce((n, x) => n + x.late, 0),
        absent: people.reduce((n, x) => n + x.absent, 0),
      },
      people,
    });
  } catch (e) {
    console.error("Staff attendance month error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// GET /api/staff/attendance?date=DD-MM-YYYY   (owner / manager)
const team = async (req, res) => {
  try {
    const date = /^\d{2}-\d{2}-\d{4}$/.test(String(req.query.date || "")) ? String(req.query.date) : dateKey();
    const [staff, rows, s] = await Promise.all([
      User.find({ role: { $in: PANEL_ROLES } }).select("name role phone").lean(),
      StaffAttendance.find({ date }).lean(),
      settings(),
    ]);
    const byUser = new Map(rows.map((r) => [String(r.userId), r]));
    const people = staff
      .map((x) => {
        const r = byUser.get(String(x._id));
        return {
          userId: String(x._id),
          name: x.name || "Staff",
          role: x.role,
          roleName: ROLE_NAMES[x.role] || x.role,
          ...(r ? row(r) : { status: "Absent", time: "", lateByMinutes: 0 }),
        };
      })
      .sort((a, b) => ["Absent", "Late", "Present"].indexOf(a.status) - ["Absent", "Late", "Present"].indexOf(b.status) || a.name.localeCompare(b.name));
    res.set("Cache-Control", "no-store");
    res.status(200).json({
      success: true,
      date,
      settings: publicSettings(s),
      present: people.filter((x) => x.status === "Present").length,
      late: people.filter((x) => x.status === "Late").length,
      absent: people.filter((x) => x.status === "Absent").length,
      people,
    });
  } catch (e) {
    console.error("Staff attendance team error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// PUT /api/staff/attendance/settings { startTime, graceMinutes }   (owner / manager)
const saveSettings = async (req, res) => {
  try {
    if (!req.user || !ADMIN_ROLES.includes(req.user.role)) return res.status(403).json({ message: "Only the owner or a manager can change this." });
    const cur = await settings();
    const startTime = req.body.startTime !== undefined ? cleanTime(req.body.startTime) : cur.startTime;
    if (!startTime) return res.status(400).json({ message: "Office start time looks wrong (example 09:30)." });
    const g = req.body.graceMinutes !== undefined ? Number(req.body.graceMinutes) : cur.graceMinutes;
    if (!Number.isFinite(g) || g < 0 || g > 120) return res.status(400).json({ message: "On-time minutes must be 0 – 120." });
    const value = { startTime, graceMinutes: Math.round(g) };
    await AppConfig.findOneAndUpdate({ key: KEY }, { $set: { value, updatedByName: req.user.name || "" } }, { upsert: true });
    res.status(200).json({ success: true, message: `Office starts ${label(startTime)} • on time until ${publicSettings(value).onTimeUntil}`, settings: publicSettings(value) });
  } catch (e) {
    console.error("Staff attendance settings error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

module.exports = { markMine, mine, team, teamMonth, saveSettings, _internal: { cleanTime, statusAt, label, publicSettings } };
