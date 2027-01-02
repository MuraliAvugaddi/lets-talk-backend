// Must be the very first line: every Date in this process uses India time.
// (Attendance logic also uses explicit IST helpers in utils/time.js.)
process.env.TZ = "Asia/Kolkata";

const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const mongoose = require("mongoose");
const dotenv = require("dotenv");
const cors = require("cors");
const compression = require("compression");
const cron = require("node-cron");

dotenv.config();

const { getJwtSecret, resolveUser } = require("./middleware/authMiddleware");
const { STAFF_ROLES, ADMIN_ROLES, OFFICE_ROLES } = require("./utils/normalize");

// =====================================================
// ENVIRONMENT CHECK — fail fast instead of running half-configured
// =====================================================
try {
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI is missing");
  getJwtSecret();
} catch (err) {
  console.error(`❌ Config error: ${err.message}`);
  process.exit(1);
}
if (!process.env.STREAM_API_KEY || !process.env.STREAM_API_SECRET) {
  console.warn("⚠️ STREAM_API_KEY / STREAM_API_SECRET not set — live classes will fail to get tokens");
}
console.log(`🎧 Live classes: ${String(process.env.LIVE_PROVIDER || "stream").toLowerCase() === "livekit" ? "LiveKit (own server)" : "Stream"}`);
console.log(`🔐 ENFORCE_AUTH = ${process.env.ENFORCE_AUTH === "true" ? "ON" : "OFF (transition mode)"}`);

// =====================================================
// ROUTES / CONTROLLERS
// =====================================================
const userRoutes = require("./Routes/UserRoutes/authRoute");
const testRoutes = require("./Routes/UserRoutes/testRoute");
const liveRoutes = require("./Routes/UserRoutes/liveRoute");
const streamRoute = require("./Routes/UserRoutes/streamRoute");
const sectionMergeRoutes = require("./Routes/UserRoutes/sectionMergeRoute");
const feeRoutes = require("./Routes/UserRoutes/feeRoute");
const practiceRoutes = require("./Routes/UserRoutes/practiceRoute");
const promoRoutes = require("./Routes/UserRoutes/promoRoute");
const materialRoutes = require("./Routes/UserRoutes/materialRoute");
const stageMessageRoutes = require("./Routes/UserRoutes/stageMessageRoute");
const classRequestRoutes = require("./Routes/UserRoutes/classRequestRoute");
const classModeRoutes = require("./Routes/UserRoutes/classModeRoute");
const rtcRoutes = require("./Routes/UserRoutes/rtcRoute");

const { autoMarkAbsent } = require("./Controllers/UserContollers/attendanceController");
const { resetMonthlyFeesForNewMonth, catchUpMonthlyReset } = require("./Controllers/UserContollers/authController");

// =====================================================
// APP + SOCKET.IO
// =====================================================
const app = express();
const server = http.createServer(app);
// 🔌 Keep connections open longer than Caddy does (Caddy reuses them for many
// students). Node's default (5 s) makes Caddy reconnect again and again and can
// cause random "502" errors when 2,000 students arrive together.
server.keepAliveTimeout = 75000;
server.headersTimeout = 76000;

app.set("trust proxy", 1); // Render sits behind a proxy (needed for correct client IPs / rate limits)
app.disable("x-powered-by");

const corsOrigin = process.env.CORS_ORIGINS ? process.env.CORS_ORIGINS.split(",").map((s) => s.trim()) : "*";

const io = new Server(server, {
  cors: { origin: corsOrigin, methods: ["GET", "POST"] },
  pingInterval: 25000,
  pingTimeout: 20000,
});
// 🧩 multi-core mode (cluster.js): live messages reach students on EVERY worker
if (require("cluster").isWorker) {
  io.adapter(require("@socket.io/cluster-adapter").createAdapter());
}
// Only ONE process runs the daily jobs + start-up fixes (the "leader").
// Single process (laptop / old setup) → it is the leader.
const IS_LEADER = process.env.CRON_LEADER !== "0";

app.use(cors({ origin: corsOrigin }));
// gzip: the admin's 2,500-student list is ~10x smaller (3 MB → ~300 KB). Apps unzip it automatically.
app.use(compression({ threshold: 1024 }));
app.use(express.json({ limit: "1mb" }));
// 🔐 block MongoDB operator injection: {"phone": {"$ne": ""}} in a JSON body → key removed
//    (Express 5 query strings are already plain text, so only the body needs cleaning)
const stripMongoKeys = (v, depth = 0) => {
  if (!v || typeof v !== "object" || depth > 8) return v;
  if (Array.isArray(v)) return v.forEach((x) => stripMongoKeys(x, depth + 1)), v;
  for (const k of Object.keys(v)) {
    if (k.startsWith("$") || k.includes(".")) delete v[k];
    else stripMongoKeys(v[k], depth + 1);
  }
  return v;
};
app.use((req, res, next) => {
  if (req.body && typeof req.body === "object") stripMongoKeys(req.body);
  next();
});
// 📊 count every API call (which screen keeps the server busy?) → log line every 5 min: "📊 [stats …]"
const reqStats = require("./utils/reqStats");
// 📬🔒🔁 queue, locks, idempotency (registered here so their indexes get built at start)
require("./Models/job");
require("./Models/lock");
require("./Models/idempotencyKey");
app.use(reqStats.middleware);

require("./utils/realtime").set(io); // background notifications can update open apps too
app.use((req, res, next) => {
  req.io = io;
  next();
});

// =====================================================
// ROUTES
// =====================================================
app.get("/api/admin/server-stats", require("./middleware/authMiddleware").requireAuth("admin", "manager"), reqStats.endpoint);
// 🚦 TRAFFIC — one screen for the owner: who is online, how many in classes, how busy the server is
//    GET /api/admin/traffic
app.get("/api/admin/traffic", require("./middleware/authMiddleware").requireAuth("admin", "manager"), async (req, res) => {
  const os = require("os");
  const out = { at: new Date().toISOString(), pid: process.pid };
  try {
    // 👥 online now: every connected app (all workers, via the cluster adapter)
    const sockets = await Promise.race([io.fetchSockets(), new Promise((r) => setTimeout(() => r(null), 3000))]);
    const online = { students: 0, trainers: 0, staff: 0, guests: 0, total: 0 };
    const seen = new Set();
    for (const sk of sockets || []) {
      const u = sk.data && sk.data.user;
      const key = u ? String(u._id) : `g_${sk.id}`;
      if (seen.has(key)) continue; // one person with 2 sockets = 1
      seen.add(key);
      if (!u) online.guests++;
      else if (u.role === "student") online.students++;
      else if (u.role === "teacher") online.trainers++;
      else online.staff++;
    }
    online.total = seen.size;
    out.online = sockets ? online : null;
  } catch (_) {
    out.online = null;
  }
  try {
    // 🎧 live classes right now
    const lk = require("./utils/livekit");
    if (lk.provider() === "livekit" && lk.isConfigured()) {
      const rooms = await Promise.race([lk.listLiveRooms(), new Promise((r) => setTimeout(() => r(null), 3000))]);
      out.classes = rooms ? { rooms: rooms.length, inside: rooms.reduce((t, r) => t + (r.participants || 0), 0) } : null;
    }
  } catch (_) {
    out.classes = null;
  }
  // 🖥 this server
  const mem = process.memoryUsage();
  const workers = Math.max(1, Number(process.env.WORKERS) || 1);
  out.server = {
    workers,
    cores: os.cpus().length,
    load1: Math.round(os.loadavg()[0] * 100) / 100,
    freeMemMB: Math.round(os.freemem() / 1048576),
    totalMemMB: Math.round(os.totalmem() / 1048576),
    workerMemMB: Math.round(mem.rss / 1048576),
    uptimeMin: Math.round(process.uptime() / 60),
  };
  // 📊 requests (this worker; Linux shares requests evenly, so × workers ≈ whole server)
  out.requests = reqStats.snapshot();
  try {
    out.queue = await require("./utils/jobs").stats(); // 📬 background jobs: waiting / failed
  } catch (_) {
    out.queue = null;
  }
  res.set("Cache-Control", "no-store");
  res.status(200).json(out);
});
app.use("/api", userRoutes);
app.use("/api/test", testRoutes);
app.use("/api/live", liveRoutes);
app.use("/api/stream", streamRoute);
app.use("/api/admin", sectionMergeRoutes);
app.use("/api/fee", feeRoutes);
app.use("/api/practice", practiceRoutes);
app.use("/api/promo", promoRoutes); // posters & reels on the student home screen
app.use("/api/materials", materialRoutes); // 📚 study material PDFs (admin uploads, phones keep them offline)
app.use("/api/stage-messages", stageMessageRoutes); // 📨 admin → messages for one stage / online / offline
app.use("/api/requests", classRequestRoutes); // 🙋 student → trainer → manager requests
app.use("/api/chat", require("./Routes/UserRoutes/chatRoute")); // 💬 stage chat: student ↔ trainer ↔ manager
app.use("/api/class-mode", classModeRoutes); // 🌧 rain day / 🎙 principal class
app.use("/api/rtc", rtcRoutes);
app.use("/api/clubs", require("./Routes/UserRoutes/clubRoute")); // 🗣 English / Hindi Stage 1–7 clubs // 🎧 LiveKit audio classes (own server)

app.get("/", (req, res) => {
  res.status(200).json({
    success: true,
    message: "Let's Speak Backend is running",
    database: mongoose.connection.readyState === 1 ? "connected" : "disconnected",
    time: new Date().toISOString(),
  });
});

// 404
app.use((req, res) => res.status(404).json({ message: "Not found" }));

// Central error handler (multer limits, bad JSON, etc.)
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err && (err.code === "LIMIT_FILE_SIZE" || err.name === "MulterError")) {
    return res.status(400).json({ message: err.code === "LIMIT_FILE_SIZE" ? "File too large (max 5 MB)" : err.message });
  }
  if (err && err.type === "entity.parse.failed") {
    return res.status(400).json({ message: "Invalid JSON body" });
  }
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error("❌ Unhandled route error:", err);
  res.status(status).json({ message: status >= 500 ? "Server Error" : err.message });
});

// =====================================================
// SOCKET AUTH + ROOMS
// Clients may send their JWT: io(url, { auth: { token } }).
// =====================================================
io.use(async (socket, next) => {
  const token = socket.handshake.auth?.token || socket.handshake.query?.token;
  if (token) {
    const { user } = await resolveUser(String(token));
    if (user) socket.data.user = user.role === "mentor" ? { ...user, role: "manager", realRole: "mentor" } : user; // 🧑‍🏫 mentor = manager
  }
  next();
});

io.on("connection", (socket) => {
  const user = socket.data.user;
  const enforce = process.env.ENFORCE_AUTH === "true";

  // Auto-join own room when the token is known
  if (user) socket.join(String(user._id));

  socket.on("join_user_room", (userId) => {
    if (!userId) return;
    const cleanId = String(userId).trim();
    if (user && String(user._id) !== cleanId) return; // can't listen to someone else's room
    if (!user && enforce) return;
    socket.join(cleanId);
  });

  // 🔐 admin_room carries student names + phone numbers (student_update, fees, admissions …)
  //    → ONLY a logged-in manager / admin / office account. Never without a token (the admin
  //    app always sends it) and never a trainer (trainers must not see student phones).
  socket.on("join_admin_room", () => {
    if (!user) return;
    if (!ADMIN_ROLES.includes(user.role) && !OFFICE_ROLES.includes(user.role)) return;
    socket.join("admin_room");
  });
});

// =====================================================
// DATABASE
// =====================================================
const connectDatabase = async () => {
  await mongoose.connect(process.env.MONGO_URI, {
    serverSelectionTimeoutMS: 10000,
    maxPoolSize: 50,
    minPoolSize: 5,
  });
  console.log(`✅ MongoDB connected (${mongoose.connection.name})`);
};

// One-time fixes for indexes that were causing data loss / collisions
const runStartupMigrations = async () => {
  const drop = async (collection, indexName, why) => {
    try {
      await mongoose.connection.db.collection(collection).dropIndex(indexName);
      console.log(`🧹 Dropped index ${collection}.${indexName} (${why})`);
    } catch (err) {
      if (err.codeName !== "IndexNotFound" && err.code !== 27 && err.codeName !== "NamespaceNotFound") {
        console.warn(`⚠️ Could not drop ${collection}.${indexName}: ${err.message}`);
      }
    }
  };
  await drop("results", "completedAt_1", "TTL was deleting test results after 4 days");

  // 🧹 Any TTL index left from old schemas (tests.createdAt, results.completedAt, …) keeps deleting
  // documents in MongoDB even after `expires` was removed from the code. None of our data should
  // expire on its own, so remove every TTL index we find.
  try {
    const collections = await mongoose.connection.db.listCollections({}, { nameOnly: true }).toArray();
    for (const { name } of collections) {
      if (name.startsWith("system.")) continue;
      if (["jobs", "locks", "idempotencykeys"].includes(name)) continue; // these SHOULD clean themselves
      const indexes = await mongoose.connection.db.collection(name).indexes().catch(() => []);
      for (const ix of indexes) {
        if (ix.expireAfterSeconds !== undefined && ix.name !== "_id_") {
          await drop(name, ix.name, `TTL index (expireAfterSeconds=${ix.expireAfterSeconds}) was auto-deleting data`);
        }
      }
    }
  } catch (err) {
    console.warn(`⚠️ TTL index check: ${err.message}`);
  }
  await drop("attendances", "userId_1_stage_1_date_1_batchTime_1", "replaced by index that includes language");
  await drop("users", "phone_1", "same number may now have a student AND a trainer account (phone_1_role_1)");
  await drop("studymaterials", "language_1_stage_1_day_1", "English Stage 5–7 materials now have months (index includes month)");
  await drop("staffattendances", "userId_1_date_1", "office staff now mark twice a day (morning + afternoon)");

  // Build the new indexes defined in the models
  for (const name of ["User", "Attendance", "Result", "Test", "StudyMaterial", "ClubAttendance", "ClubAccess", "ClubAccessLog", "ChatThread", "ChatMessage", "StaffAttendance", "TrainerLeave", "Admission", "ClubMerge", "Job", "Lock", "IdempotencyKey"]) {
    try {
      await mongoose.model(name).syncIndexes();
    } catch (err) {
      console.warn(`⚠️ Index sync for ${name}: ${err.message}`);
    }
  }
};

mongoose.connection.on("error", (error) => console.error("❌ MongoDB error:", error.message));
mongoose.connection.on("disconnected", () => console.log("🔴 MongoDB disconnected"));

// =====================================================
// CRON JOBS (India time)
// =====================================================
const cronOptions = { timezone: "Asia/Kolkata", noOverlap: true };
// multi-core: only the leader worker runs the jobs (otherwise 4 workers = 4× absent marks / pushes)
// 🔒 + a lock in MongoDB, so even with 2+ SERVERS a job runs once (name = its place in this file)
let cronNo = 0;
const schedule = (expr, fn, opts) => {
  const name = `cron#${++cronNo}`;
  if (!IS_LEADER) return { stop() {} };
  return cron.schedule(expr, () => require("./utils/lock").withLock(name, 10 * 60 * 1000, fn), opts);
};

// 20:15 IST — after the last batch (6:30–8:00 PM) has finished
const autoAbsentCron = schedule(
  process.env.AUTO_ABSENT_CRON || "15 20 * * *",
  async () => {
    if (mongoose.connection.readyState !== 1) return;
    await autoMarkAbsent();
  },
  cronOptions
);

const monthlyFeeCron = schedule(
  "0 0 1 * *",
  async () => {
    if (mongoose.connection.readyState !== 1) return;
    await resetMonthlyFeesForNewMonth();
  },
  cronOptions
);

// 🛟 server was restarting at 00:00 on the 1st → do the monthly reset within the hour
const monthlyFeeCatchUp = schedule(
  "20 * 1-3 * *",
  async () => {
    try {
      if (mongoose.connection.readyState !== 1) return;
      await catchUpMonthlyReset();
    } catch (e) {
      console.error("Monthly reset catch-up:", e.message);
    }
  },
  cronOptions
);

// 🔔 10:00 AM on the 1st → "please pay this month's fee"
const feeReminderCron = schedule(
  "0 10 1 * *",
  () => require("./utils/notify").feeReminder(),
  cronOptions
);

// 🔔 every minute: special class starts in 10 minutes → tell every student (once)
const remindedSpecial = new Set();
const specialClassCron = schedule(
  "* * * * *",
  async () => {
    try {
      if (mongoose.connection.readyState !== 1) return;
      const { getModes } = require("./utils/classMode");
      const a = (await getModes()).assembly;
      if (!a || !a.active || !a.startMinutes) return;
      const d = new Date(); // process TZ = Asia/Kolkata
      const mins = d.getHours() * 60 + d.getMinutes();
      const key = `${a.sessionKey}_${a.startMinutes}`;
      if (mins === a.startMinutes - 10 && !remindedSpecial.has(key)) {
        remindedSpecial.add(key);
        require("./utils/notify").specialClassSoon(a.title, a.startTime);
      }
    } catch (_) {}
  },
  cronOptions
);

// 🔁 every 5 minutes: "online for 1 day / 2 days / 1 week" is over → back to normal
const tempModeCron = schedule(
  "*/5 * * * *",
  async () => {
    if (mongoose.connection.readyState !== 1) return;
    await require("./Controllers/UserContollers/modeChangeController").revertExpired(io);
  },
  cronOptions
);

// 🔁 every minute: trainers with two shifts → online / offline by the clock (12:00 noon)
const trainerShiftCron = schedule(
  "* * * * *",
  async () => {
    try {
      if (mongoose.connection.readyState !== 1) return;
      await require("./utils/trainerShift").applyAll(io);
    } catch (e) {
      console.error("trainer shift:", e.message);
    }
  },
  cronOptions
);

// =====================================================
// START / SHUTDOWN
// =====================================================
const PORT = process.env.PORT || 5000;

const startServer = async () => {
  try {
    await connectDatabase();
    if (IS_LEADER) await runStartupMigrations(); // once, not in every worker
    if (IS_LEADER && process.env.NODE_ENV !== "test") require("./Controllers/UserContollers/clubController").startClubCloser(io); // 🗣 close clubs after trainer hours
    // backlog 4096: room for 2,000 phones connecting in the same second (default is only 511)
    server.listen({ port: Number(PORT), host: "0.0.0.0", backlog: 4096 }, () => {
      console.log(`🚀 Let's Speak backend on port ${PORT} (timezone ${process.env.TZ})`);
      if (process.env.NODE_ENV !== "test") reqStats.start(); // 📊 stats line every 5 min
      if (process.env.NODE_ENV !== "test") require("./utils/jobs").start(); // 📬 background job queue
    });
  } catch (error) {
    console.error("❌ Server startup failed:", error.message);
    process.exit(1);
  }
};

const shutdown = async () => {
  try {
    require("./utils/jobs").stop();
    autoAbsentCron.stop();
    monthlyFeeCron.stop();
    monthlyFeeCatchUp.stop();
    feeReminderCron.stop();
    specialClassCron.stop();
    tempModeCron.stop();
    trainerShiftCron.stop();
    io.close();
    server.close();
    await mongoose.connection.close();
    process.exit(0);
  } catch (error) {
    process.exit(1);
  }
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("unhandledRejection", (reason) => console.error("❌ UNHANDLED PROMISE REJECTION", reason));
process.on("uncaughtException", (error) => {
  console.error("❌ UNCAUGHT EXCEPTION", error);
  setTimeout(() => process.exit(1), 1000);
});

if (require.main === module) startServer();

const stopCrons = () => {
  reqStats.stop();
  autoAbsentCron.stop();
  monthlyFeeCron.stop();
  monthlyFeeCatchUp.stop();
  feeReminderCron.stop();
  specialClassCron.stop();
  tempModeCron.stop();
  trainerShiftCron.stop();
};

module.exports = { app, server, io, startServer, runStartupMigrations, stopCrons };
 