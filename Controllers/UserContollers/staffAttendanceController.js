// =====================================================
// 🗂️ OFFICE STAFF ATTENDANCE  (admin panel people mark their own attendance)
//
//   TWO marks a day, like trainers:
//     🌅 Morning   — mark by 5:30 AM  (after that = Late, minutes shown)
//     🌇 Afternoon — mark by 3:30 PM  (after that = Late, minutes shown)
//   Before 12:00 noon the tap counts for the morning, after 12:00 for the afternoon.
//   The owner / manager can change the times (⚙️ in My Attendance).
//
//   POST /api/staff/attendance/mark          → mark the CURRENT shift (no location)
//   GET  /api/staff/attendance/me?month=YYYY-MM   → my days this month + today (both shifts)
//   GET  /api/staff/attendance?date=DD-MM-YYYY    → (owner/manager) every office person, both shifts
//   GET  /api/staff/attendance/month?month=YYYY-MM → (owner/manager) every office person, whole month
//   PUT  /api/staff/attendance/settings  { morningStart: "05:30", afternoonStart: "15:30", graceMinutes: 0 }
//
// Who: owner (admin), manager, accountant, quality check. Trainers keep their own
// check-in in the trainer app — this is only for office staff.
// =====================================================
const User = require("../../Models/users");
const StaffAttendance = require("../../Models/staffAttendance");
const AppConfig = require("../../Models/appConfig");
const { PANEL_ROLES, ADMIN_ROLES } = require("../../utils/normalize");
const { dateKey, istParts } = require("../../utils/time");

const KEY = "staff_attendance";
const DEFAULTS = { morningStart: "05:30", afternoonStart: "15:30", graceMinutes: 0, splitAt: "12:00" };
const SHIFTS = ["morning", "afternoon"];
const SHIFT_NAMES = { morning: "Morning", afternoon: "Afternoon" };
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
const fromMinutes = (mins) => `${pad(Math.floor(mins / 60) % 24)}:${pad(mins % 60)}`;
/** "09:30" → "9:30 AM" */
const label = (hhmm) => {
  const [h, m] = String(hhmm).split(":").map(Number);
  return `${h % 12 === 0 ? 12 : h % 12}:${pad(m)} ${h < 12 ? "AM" : "PM"}`;
};

const settings = async () => {
  const row = await AppConfig.findOne({ key: KEY }).lean();
  const v = (row && row.value) || {};
  return {
    morningStart: cleanTime(v.morningStart) || DEFAULTS.morningStart,
    afternoonStart: cleanTime(v.afternoonStart) || DEFAULTS.afternoonStart,
    // 0 = must mark BEFORE the start time (5:30 AM / 3:30 PM)
    graceMinutes: Number.isFinite(Number(v.graceMinutes)) ? Math.max(0, Math.min(120, Math.round(Number(v.graceMinutes)))) : DEFAULTS.graceMinutes,
    splitAt: DEFAULTS.splitAt,
  };
};

const minutesNow = (now) => {
  const p = istParts(now);
  return p.hour * 60 + p.minute;
};
/** before 12:00 noon = morning, after = afternoon */
const shiftAt = (now, s = DEFAULTS) => (minutesNow(now) < toMinutes(s.splitAt) ? "morning" : "afternoon");
const startOf = (shift, s) => (shift === "afternoon" ? s.afternoonStart : s.morningStart);

/** Present / Late for a mark at [now] in its shift */
const statusAt = (now, s) => {
  const shift = shiftAt(now, s);
  const start = startOf(shift, s);
  const late = minutesNow(now) - toMinutes(start);
  return late > s.graceMinutes
    ? { shift, status: "Late", lateByMinutes: late, startTime: start }
    : { shift, status: "Present", lateByMinutes: 0, startTime: start };
};

const publicSettings = (s, now = new Date()) => {
  const until = (hhmm) => label(fromMinutes(toMinutes(hhmm) + s.graceMinutes));
  const shift = shiftAt(now, s);
  return {
    ...s,
    startTime: s.morningStart, // (older admin app)
    morningLabel: label(s.morningStart),
    afternoonLabel: label(s.afternoonStart),
    morningUntil: until(s.morningStart),
    afternoonUntil: until(s.afternoonStart),
    shift, // the shift running now
    shiftName: SHIFT_NAMES[shift],
    startLabel: label(startOf(shift, s)),
    onTimeUntil: until(startOf(shift, s)),
  };
};

/** rows saved before shifts existed have no `shift` → take it from the mark time */
const shiftOf = (r) => (SHIFTS.includes(r.shift) ? r.shift : shiftAt(r.markedAt || new Date()));

const row = (r) => ({
  date: r.date,
  shift: shiftOf(r),
  shiftName: SHIFT_NAMES[shiftOf(r)],
  status: r.status,
  lateByMinutes: r.lateByMinutes || 0,
  markedAt: r.markedAt,
  time: (() => {
    const p = istParts(r.markedAt);
    return label(`${pad(p.hour)}:${pad(p.minute)}`);
  })(),
});

/** rows of one person → { "DD-MM-YYYY": { morning: row, afternoon: row } } */
const byDay = (rows) => {
  const out = {};
  for (const r of rows) {
    const d = (out[r.date] = out[r.date] || {});
    d[shiftOf(r)] = row(r);
  }
  return out;
};

/** one word for a day (calendar colour): Late if any shift late, Present if marked, else "" */
const dayStatus = (d) => {
  const marks = SHIFTS.map((k) => d && d[k]).filter(Boolean);
  if (!marks.length) return "";
  if (marks.some((m) => m.status === "Late")) return "Late";
  return marks.length === SHIFTS.length ? "Present" : "Partial";
};

/** shifts that are already over (or running) and can be counted as absent if not marked */
const shiftsToCount = (dateStr, today, nowShift) => {
  if (dateStr !== today) return SHIFTS;
  return nowShift === "afternoon" ? ["morning"] : []; // today: running shift is not absent yet
};

// POST /api/staff/attendance/mark
const markMine = async (req, res) => {
  try {
    const u = req.user;
    if (!u || !PANEL_ROLES.includes(u.role)) return res.status(403).json({ message: "Only office staff mark attendance here." });
    const now = new Date();
    const date = dateKey(now);
    const p = istParts(now);
    const s = await settings();
    const { shift, status, lateByMinutes, startTime } = statusAt(now, s);
    const todays = await StaffAttendance.find({ userId: u._id, date }).lean();
    const existing = todays.find((r) => shiftOf(r) === shift);
    if (existing) {
      return res.status(200).json({
        success: true,
        already: true,
        message: `${SHIFT_NAMES[shift]} already marked ${existing.status} at ${row(existing).time}`,
        today: row(existing),
        shifts: byDay(todays)[date] || {},
      });
    }
    const doc = await StaffAttendance.findOneAndUpdate(
      { userId: u._id, date, shift },
      {
        $setOnInsert: {
          userId: u._id,
          name: u.name || "",
          role: u.role,
          date,
          shift,
          month: `${p.year}-${pad(p.month)}`,
          markedAt: now,
          status,
          lateByMinutes,
          startTime,
        },
      },
      { upsert: true, returnDocument: "after" }
    ).lean();
    const all = [...todays, doc];
    res.status(200).json({
      success: true,
      message:
        status === "Present"
          ? `✅ ${SHIFT_NAMES[shift]} marked Present — on time`
          : `⏰ ${SHIFT_NAMES[shift]} marked Late — ${lateByMinutes} min after ${label(startTime)}`,
      today: row(doc),
      shifts: byDay(all)[date] || {},
    });
  } catch (e) {
    if (e && e.code === 11000) return res.status(200).json({ success: true, already: true, message: "Already marked for this shift" });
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
    const today = dateKey();
    const [rows, todays, s] = await Promise.all([
      StaffAttendance.find({ userId: u._id, month }).sort({ markedAt: -1 }).lean(),
      StaffAttendance.find({ userId: u._id, date: today }).lean(),
      settings(),
    ]);
    const ps = publicSettings(s);
    const todayShifts = byDay(todays)[today] || {};
    const days = byDay(rows);
    const work = workDaysOf(month);
    let absent = 0;
    for (const d of work) for (const k of shiftsToCount(d, today, ps.shift)) if (!(days[d] && days[d][k])) absent++;
    res.set("Cache-Control", "no-store");
    res.status(200).json({
      success: true,
      month,
      settings: ps,
      // 🌅 / 🌇 today
      todayShifts: { morning: todayShifts.morning || null, afternoon: todayShifts.afternoon || null },
      today: todayShifts[ps.shift] || null, // the running shift (older admin app)
      // one entry per day for the calendar: { date, status, morning, afternoon }
      days: Object.entries(days).map(([date, d]) => ({ date, status: dayStatus(d), morning: d.morning || null, afternoon: d.afternoon || null })),
      workDays: work,
      present: rows.filter((r) => r.status === "Present").length,
      late: rows.filter((r) => r.status === "Late").length,
      absent, // shifts not marked (counted per shift)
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
    const nowShift = shiftAt(new Date());
    const rowsBy = new Map();
    for (const r of rows) {
      const k = String(r.userId);
      if (!rowsBy.has(k)) rowsBy.set(k, []);
      rowsBy.get(k).push(r);
    }
    const people = staff
      .map((x) => {
        const mine = rowsBy.get(String(x._id)) || [];
        const d = byDay(mine);
        const present = mine.filter((r) => r.status === "Present").length;
        const late = mine.filter((r) => r.status === "Late").length;
        let absent = 0;
        for (const day of work) for (const k of shiftsToCount(day, today, nowShift)) if (!(d[day] && d[day][k])) absent++;
        const counted = present + late + absent;
        const days = {};
        for (const [date, v] of Object.entries(d)) {
          days[date] = {
            status: dayStatus(v),
            morning: v.morning || null,
            afternoon: v.afternoon || null,
            time: [v.morning && v.morning.time, v.afternoon && v.afternoon.time].filter(Boolean).join(" • "),
            lateByMinutes: (v.morning ? v.morning.lateByMinutes : 0) + (v.afternoon ? v.afternoon.lateByMinutes : 0),
          };
        }
        return {
          userId: String(x._id),
          name: x.name || "Staff",
          role: x.role,
          roleName: ROLE_NAMES[x.role] || x.role,
          present, // shifts on time
          late, // shifts late
          absent, // shifts not marked
          percent: counted ? Math.round(((present + late) / counted) * 100) : null,
          onTimePercent: counted ? Math.round((present / counted) * 100) : null,
          lateMinutes: mine.reduce((n, r) => n + (r.lateByMinutes || 0), 0),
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
      perShift: true,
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

// GET /api/staff/attendance?date=DD-MM-YYYY   (owner / manager) — both shifts of that day
const team = async (req, res) => {
  try {
    const date = /^\d{2}-\d{2}-\d{4}$/.test(String(req.query.date || "")) ? String(req.query.date) : dateKey();
    const [staff, rows, s] = await Promise.all([
      User.find({ role: { $in: PANEL_ROLES } }).select("name role phone").lean(),
      StaffAttendance.find({ date }).lean(),
      settings(),
    ]);
    const ps = publicSettings(s);
    // the shift the summary is about: today → the running one; another day → afternoon (whole day done)
    const focus = date === dateKey() ? ps.shift : "afternoon";
    const rowsBy = new Map();
    for (const r of rows) {
      const k = String(r.userId);
      if (!rowsBy.has(k)) rowsBy.set(k, []);
      rowsBy.get(k).push(r);
    }
    const people = staff
      .map((x) => {
        const d = byDay(rowsBy.get(String(x._id)) || [])[date] || {};
        const m = d.morning || null;
        const a = d.afternoon || null;
        const cur = focus === "morning" ? m : a;
        return {
          userId: String(x._id),
          name: x.name || "Staff",
          role: x.role,
          roleName: ROLE_NAMES[x.role] || x.role,
          morning: m ? { status: m.status, time: m.time, lateByMinutes: m.lateByMinutes } : { status: "Absent", time: "", lateByMinutes: 0 },
          afternoon: a ? { status: a.status, time: a.time, lateByMinutes: a.lateByMinutes } : { status: "Absent", time: "", lateByMinutes: 0 },
          // older admin app: one status = the shift in focus
          ...(cur ? { status: cur.status, time: cur.time, lateByMinutes: cur.lateByMinutes } : { status: "Absent", time: "", lateByMinutes: 0 }),
        };
      })
      .sort((a, b) => ["Absent", "Late", "Present"].indexOf(a.status) - ["Absent", "Late", "Present"].indexOf(b.status) || a.name.localeCompare(b.name));
    const count = (k, st) => people.filter((x) => x[k].status === st).length;
    res.set("Cache-Control", "no-store");
    res.status(200).json({
      success: true,
      date,
      settings: ps,
      shift: focus,
      present: people.filter((x) => x.status === "Present").length,
      late: people.filter((x) => x.status === "Late").length,
      absent: people.filter((x) => x.status === "Absent").length,
      shifts: {
        morning: { present: count("morning", "Present"), late: count("morning", "Late"), absent: count("morning", "Absent") },
        afternoon: { present: count("afternoon", "Present"), late: count("afternoon", "Late"), absent: count("afternoon", "Absent") },
      },
      people,
    });
  } catch (e) {
    console.error("Staff attendance team error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

// PUT /api/staff/attendance/settings { morningStart, afternoonStart, graceMinutes }   (owner / manager)
const saveSettings = async (req, res) => {
  try {
    if (!req.user || !ADMIN_ROLES.includes(req.user.role)) return res.status(403).json({ message: "Only the owner or a manager can change this." });
    const cur = await settings();
    const b = req.body || {};
    const mIn = b.morningStart !== undefined ? b.morningStart : b.startTime; // older app sent startTime
    const morningStart = mIn !== undefined ? cleanTime(mIn) : cur.morningStart;
    const afternoonStart = b.afternoonStart !== undefined ? cleanTime(b.afternoonStart) : cur.afternoonStart;
    if (!morningStart || toMinutes(morningStart) >= toMinutes(DEFAULTS.splitAt))
      return res.status(400).json({ message: "Morning time must be before 12:00 noon (example 05:30)." });
    if (!afternoonStart || toMinutes(afternoonStart) < toMinutes(DEFAULTS.splitAt))
      return res.status(400).json({ message: "Afternoon time must be after 12:00 noon (example 15:30)." });
    const g = b.graceMinutes !== undefined ? Number(b.graceMinutes) : cur.graceMinutes;
    if (!Number.isFinite(g) || g < 0 || g > 120) return res.status(400).json({ message: "On-time minutes must be 0 – 120." });
    const value = { morningStart, afternoonStart, graceMinutes: Math.round(g) };
    await AppConfig.findOneAndUpdate({ key: KEY }, { $set: { value, updatedByName: req.user.name || "" } }, { upsert: true });
    const ps = publicSettings({ ...value, splitAt: DEFAULTS.splitAt });
    res.status(200).json({
      success: true,
      message: `Morning by ${ps.morningUntil} • Afternoon by ${ps.afternoonUntil}`,
      settings: ps,
    });
  } catch (e) {
    console.error("Staff attendance settings error:", e);
    res.status(500).json({ message: "Server Error" });
  }
};

module.exports = {
  markMine,
  mine,
  team,
  teamMonth,
  saveSettings,
  _internal: { cleanTime, statusAt, label, publicSettings, shiftAt, dayStatus, shiftsToCount },
};
