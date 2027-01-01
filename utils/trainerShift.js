// =====================================================
// 🔁 TRAINER WITH TWO SHIFTS (same stage, two modes)
//
// Example: Raju = Stage 5. Morning (before 12:00 noon) ONLINE in stream E3,
// afternoon (from 12:00) OFFLINE. The manager turns this on in the admin app.
// Every minute the server checks these trainers and switches their `mode` +
// `teacherSection`, so EVERY screen (roster, live class, attendance rules,
// chat, admin boards) follows automatically:
//   • morning online  → join the 5:30 AM class by 5:25 AM (online rule)
//   • afternoon offline → GPS check-in by 3:20 PM (offline rule)
// =====================================================
const User = require("../Models/users");
const { istMinutesOfDay } = require("./time");

const SPLIT = (() => {
  const v = String(process.env.TRAINER_SHIFT_SPLIT || "12:00").match(/^(\d{1,2}):(\d{2})$/);
  return v ? Number(v[1]) * 60 + Number(v[2]) : 12 * 60;
})();

const other = (m) => (m === "offline" ? "online" : "offline");
const cleanSection = (s) => {
  const v = String(s || "").trim().toUpperCase();
  return /^[A-Z]$/.test(v) ? v : "";
};

/** which shift it is now: "morning" (before 12:00) | "afternoon" */
const shiftNow = (mins = istMinutesOfDay()) => (mins < SPLIT ? "morning" : "afternoon");

/** the mode + section this trainer should have at `mins` (null = not a two-shift trainer) */
const wanted = (u, mins = istMinutesOfDay()) => {
  const t = u && u.twoShift;
  if (!t || !t.on) return null;
  const morning = t.morning === "offline" ? "offline" : "online";
  const shift = shiftNow(mins);
  const mode = shift === "morning" ? morning : other(morning);
  return { shift, mode, section: mode === "online" ? cleanSection(t.section) || "A" : "None" };
};

/** switch every two-shift trainer whose mode / section is not right for now */
const applyAll = async (io, now = new Date()) => {
  const mins = istMinutesOfDay(now);
  const list = await User.find({ role: "teacher", "twoShift.on": true })
    .select("name mode teacherSection twoShift")
    .lean();
  let changed = 0;
  for (const u of list) {
    const w = wanted(u, mins);
    if (!w) continue;
    const sec = String(u.teacherSection || "None");
    if (u.mode === w.mode && sec.toUpperCase() === w.section.toUpperCase()) continue;
    await User.updateOne({ _id: u._id }, { $set: { mode: w.mode, teacherSection: w.section } });
    changed++;
    console.log(`🔁 ${u.name}: ${w.shift} shift → ${w.mode}${w.mode === "online" ? " " + w.section : ""}`);
    if (io) {
      io.to(String(u._id)).emit("shift_changed", { mode: w.mode, section: w.section, shift: w.shift });
      io.to("admin_room").emit("staff_update", { userId: String(u._id), mode: w.mode, section: w.section });
    }
  }
  return changed;
};

module.exports = { wanted, applyAll, shiftNow, _internal: { SPLIT, cleanSection } };
