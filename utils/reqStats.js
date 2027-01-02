// =====================================================
// 📊 REQUEST STATS — which API calls keep the server busy?
//
// Counts every request per route (GET /api/attendance/sync …): how many,
// total time, slowest, bytes sent. Every STATS_EVERY_MIN minutes (default 5)
// each backend worker prints ONE line per busy route to the log, then starts
// counting again:
//
//   📊 [stats 12:35 w31] 2840 req in 5 min (9.5/s) · busiest by time:
//   📊    1. GET  /api/admin/users          120×  avg 410ms  max 1900ms  total 49.2s  18.4MB
//   📊    2. POST /api/attendance/sync     1500×  avg  12ms  max   90ms  total 18.0s   0.2MB
//
// Read it on the server:   docker logs --since 10m letsspeak-api 2>&1 | grep 📊
// Costs almost nothing (a few numbers in memory). STATS_EVERY_MIN=0 → off.
// =====================================================
const EVERY_MIN = Number(process.env.STATS_EVERY_MIN ?? 5);
const TOP = 12;

let window = new Map();
let started = Date.now();
let last = null; // previous window (for the admin endpoint)

// /api/users/65f1c0…/attendance → /api/users/:id/attendance
const normalize = (p) =>
  String(p || "")
    .split("?")[0]
    .replace(/\/[0-9a-f]{24}(?=\/|$)/gi, "/:id")
    .replace(/\/\d{10,}(?=\/|$)/g, "/:num")
    .replace(/\/\d+(?=\/|$)/g, "/:n")
    .slice(0, 80);

const routeOf = (req) => {
  // the route pattern Express matched (best), else the cleaned path
  if (req.route && req.route.path && typeof req.route.path === "string") {
    return normalize(`${req.baseUrl || ""}${req.route.path}`);
  }
  return normalize(req.originalUrl || req.url);
};

const middleware = (req, res, next) => {
  if (EVERY_MIN <= 0) return next();
  const t0 = process.hrtime.bigint();
  res.on("finish", () => {
    try {
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      const key = `${req.method} ${routeOf(req)}`;
      const s = window.get(key) || { n: 0, ms: 0, max: 0, bytes: 0, errors: 0 };
      s.n += 1;
      s.ms += ms;
      if (ms > s.max) s.max = ms;
      s.bytes += Number(res.getHeader("content-length")) || 0;
      if (res.statusCode >= 500) s.errors += 1;
      window.set(key, s);
    } catch (_) {
      /* never break a request for stats */
    }
  });
  next();
};

const summarize = (map, since) => {
  const secs = Math.max(1, (Date.now() - since) / 1000);
  const rows = [...map.entries()].map(([route, s]) => ({
    route,
    count: s.n,
    avgMs: Math.round(s.ms / s.n),
    maxMs: Math.round(s.max),
    totalSec: Math.round(s.ms / 100) / 10,
    mb: Math.round(s.bytes / 1e5) / 10,
    errors: s.errors,
  }));
  rows.sort((a, b) => b.totalSec - a.totalSec || b.count - a.count);
  const total = rows.reduce((a, r) => a + r.count, 0);
  return { since: new Date(since).toISOString(), seconds: Math.round(secs), total, perSec: Math.round((total / secs) * 10) / 10, rows };
};

const flush = () => {
  const s = summarize(window, started);
  last = s;
  window = new Map();
  started = Date.now();
  if (!s.total) return;
  const hhmm = new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Kolkata" });
  const lines = [`📊 [stats ${hhmm} w${process.pid}] ${s.total} req in ${Math.round(s.seconds / 60)} min (${s.perSec}/s) · busiest by time:`];
  s.rows.slice(0, TOP).forEach((r, i) => {
    lines.push(
      `📊   ${String(i + 1).padStart(2)}. ${r.route.padEnd(48)} ${String(r.count).padStart(6)}×  avg ${String(r.avgMs).padStart(5)}ms  max ${String(r.maxMs).padStart(6)}ms  total ${String(r.totalSec).padStart(6)}s  ${r.mb}MB${r.errors ? `  ⚠️${r.errors} errors` : ""}`
    );
  });
  console.log(lines.join("\n"));
};

let timer = null;
const start = () => {
  if (EVERY_MIN <= 0 || timer) return;
  timer = setInterval(flush, EVERY_MIN * 60 * 1000);
  if (timer.unref) timer.unref();
};
const stop = () => {
  if (timer) clearInterval(timer);
  timer = null;
};

// GET /api/admin/server-stats → this worker's counting so far + the last full window
const endpoint = (req, res) => res.status(200).json({ pid: process.pid, now: summarize(window, started), last });

/** for the Traffic screen: the counting so far (this worker) + the last full window, top 15 routes */
const snapshot = () => {
  const cut = (x) => (x ? { ...x, rows: x.rows.slice(0, 15) } : null);
  return { now: cut(summarize(window, started)), last: cut(last), everyMin: EVERY_MIN };
};

module.exports = { middleware, start, stop, endpoint, snapshot, _internal: { normalize, summarize, flush, reset: () => (window = new Map()) } };
