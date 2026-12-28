// Reads the admin's special-class switches (rain day / principal class).
// Cached for a few seconds so 500 students joining at once don't hit the DB 500 times.
const ClassMode = require("../Models/classMode");

let cache = null;
let cacheAt = 0;
const TTL_MS = 5000;

const parseTime = (label) => {
  const m = String(label || "").trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2]);
  const mod = (m[3] || "").toUpperCase();
  if (h > 23 || min > 59) return null;
  if (mod === "PM" && h < 12) h += 12;
  if (mod === "AM" && h === 12) h = 0;
  return h * 60 + min;
};

const formatTime = (minutes) => {
  const h24 = Math.floor(minutes / 60);
  const m = minutes % 60;
  const ampm = h24 >= 12 ? "PM" : "AM";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${String(h12).padStart(2, "0")}:${String(m).padStart(2, "0")} ${ampm}`;
};

let rawCache = null;

/**
 * 🌐 English OFFLINE stage merged into an ONLINE stream (admin: Stream Merge → Merge stages)
 * works like "offline classes online" for those stages: offline students see "Join online
 * class", attendance is taken online, the server sends them to the online stream's room.
 * → added to rain.stages here (the real rain switch is untouched; admins see the real one).
 */
const withOnlineMerges = async (rain) => {
  let rows = [];
  try {
    rows = await require("../Models/stageMerge")
      .find({ language: "English", isActive: true, mode: "offline", hostMode: "online" })
      .lean();
  } catch (_) {
    return rain;
  }
  const stages = [...new Set(rows.map((r) => r.guestStage).filter(Boolean))];
  if (!stages.length) return rain;
  if (rain && (!Array.isArray(rain.stages) || !rain.stages.length)) return rain; // already every stage
  if (rain) return { ...rain, stages: ALL_STAGES.filter((st) => rain.stages.includes(st) || stages.includes(st)) };
  return { kind: "rain", active: true, note: "Your class is merged with an online class today", stages, fromMerge: true };
};

const getModes = async ({ fresh = false, raw = false } = {}) => {
  if (!fresh && cache && Date.now() - cacheAt < TTL_MS) return raw ? rawCache || cache : cache;
  const docs = await ClassMode.find({ active: true }).lean();
  rawCache = {
    rain: docs.find((d) => d.kind === "rain") || null,
    assembly: docs.find((d) => d.kind === "assembly") || null,
  };
  cache = { ...rawCache, rain: await withOnlineMerges(rawCache.rain) };
  cacheAt = Date.now();
  return raw ? rawCache : cache;
};

// 🧩 multi-core: every worker forgets the old class mode at once
const bus = require("./clusterBus");
bus.on("classMode.invalidate", () => {
  cache = null;
  rawCache = null;
  cacheAt = 0;
});
const invalidate = () => bus.publish("classMode.invalidate");

// 🌐 "Offline classes online" may be for some stages only (admin picks Stage 1, 3 …).
// rain.stages empty → every stage. stage = "stage1" … "stage7".
const ALL_STAGES = ["stage1", "stage2", "stage3", "stage4", "stage5", "stage6", "stage7"];
const cleanStages = (list) => {
  const arr = Array.isArray(list) ? list : String(list || "").split(",");
  const out = new Set();
  for (const x of arr) {
    const m = String(x || "").toLowerCase().replace(/\s+/g, "").match(/^(?:stage)?([1-7])$/);
    if (m) out.add(`stage${m[1]}`);
  }
  const sorted = ALL_STAGES.filter((s) => out.has(s));
  return sorted.length === ALL_STAGES.length ? [] : sorted; // all 7 picked = "all"
};
const rainCovers = (rain, stage) => {
  if (!rain || rain.active === false) return false;
  const list = Array.isArray(rain.stages) ? rain.stages : [];
  if (!list.length) return true;
  return list.includes(String(stage || "").toLowerCase().replace(/\s+/g, ""));
};

// Principal class arrival: on time until 15 min after the start, then late
const ASSEMBLY_GRACE_MIN = 15;
const assemblyArrival = (assembly, minutesNow) =>
  !assembly || minutesNow <= (assembly.startMinutes || 0) + ASSEMBLY_GRACE_MIN ? "Present" : "Late";

// tests: put a known state in the cache (no database)
const _prime = (modes) => {
  cache = { rain: null, assembly: null, ...modes };
  rawCache = cache;
  cacheAt = Date.now() + 3600000;
};

module.exports = { _prime, getModes, invalidate, parseTime, formatTime, assemblyArrival, cleanStages, rainCovers, ALL_STAGES };
