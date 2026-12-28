// 📝 Trainer promotion requests → admin approves · 🎓 course completed · 🚪 dropout material 1…N
process.env.TZ = "Asia/Kolkata";
process.env.JWT_SECRET = "test_secret_that_is_definitely_longer_than_32_chars";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/never-used";
process.env.ENFORCE_AUTH = "false";

const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

// no pushes / sockets in tests
const push = require("../utils/push");
push.later = () => {};
push.toUsers = async () => {};

const sa = require("../utils/stageAccess");
const User = require("../Models/users");
const PromotionRequest = require("../Models/promotionRequest");
const Dropout = require("../Models/dropout");
const StageMerge = require("../Models/stageMerge");
const Attendance = require("../Models/attendance");
const ctrl = require("../Controllers/UserContollers/promotionRequestController");
const { promoteOne } = require("../Controllers/UserContollers/promotionController")._internal;

const on = (...st) => Object.fromEntries(sa.STAGES.map((s) => [s, st.includes(s)]));
const id = () => new mongoose.Types.ObjectId();
const chain = (result) => {
  const q = { select: () => q, sort: () => q, limit: () => q, lean: async () => result, then: (r, j) => Promise.resolve(result).then(r, j) };
  return q;
};
const call = async (fn, req) => {
  const out = {};
  const res = { status: (c) => ((out.code = c), res), json: (b) => ((out.body = b), res) };
  await fn({ io: null, body: {}, query: {}, ...req }, res);
  return out;
};
Attendance.aggregate = async () => [];
StageMerge.find = () => ({ lean: async () => [] });

test("dropout at Stage 4 (joined at Stage 3) → study material Stage 1 … 4 only", () => {
  const u = { englishAccess: on("stage4"), englishDone: on("stage3"), hindiAccess: on(), hindiDone: on() };
  sa.fillDoneUpTo(u, "English");
  assert.deepEqual(sa.STAGES.filter((s) => u.englishDone[s]), ["stage1", "stage2", "stage3"]); // stage4 still current here
  assert.equal(sa.fillDoneUpTo(u, "Hindi"), false); // never had Hindi → nothing opened
});

test("Stage 7 promoted → course completed: all 7 stages material, date saved, no class", () => {
  const u = { role: "student", englishAccess: on("stage7"), englishDone: on("stage5", "stage6"), englishBatch: {} };
  const r = promoteOne(u, "English", "stage7");
  assert.equal(r.to, null);
  assert.ok(u.englishCompletedAt instanceof Date);
  assert.equal(sa.STAGES.every((s) => u.englishDone[s]), true);
  assert.equal(sa.anyOn(u.englishAccess), false);
  assert.equal(sa.isCompleted(u, "English"), true);
  assert.match(sa.liveBlockReason(u, "English", "stage7"), /You finished/);
  assert.equal(sa.hasMaterial(u, "English", "stage1"), true);
  // admin switches a stage on again → no longer "completed"
  u.englishAccess = on("stage7");
  sa.tidy(u);
  assert.equal(u.englishCompletedAt, null);
});

test("trainer class: English Stream E2 trainer sees only Stage 1 · B · online; Hindi Stage 1 trainer also sees merged Stage 2", async () => {
  const en = await ctrl._internal.trainerClass({ role: "teacher", language: "English", teacherStage: "stage1", teacherSection: "B", mode: "online" });
  assert.equal(en.query["englishAccess.stage1"], true);
  assert.equal(en.query.onlineSection, "B");
  // 27 Dec: home mode (a converted offline student stays with the offline trainer)
  assert.deepEqual(en.query.$and, [require("../utils/normalize").homeModeQuery("online")]);

  StageMerge.find = () => ({ lean: async () => [{ _id: "m", language: "Hindi", hostStage: "stage1", guestStage: "stage2", isActive: true }] });
  const hi = await ctrl._internal.trainerClass({ role: "teacher", language: "Hindi", teacherStage: "stage1", teacherSection: "None" });
  assert.deepEqual(hi.stages, ["stage1", "stage2"]);
  assert.equal(ctrl._internal.ownStageIn({ hindiAccess: on("stage2") }, hi), "stage2");
  StageMerge.find = () => ({ lean: async () => [] });

  const club = await ctrl._internal.trainerClass({ role: "teacher", language: "English", teacherStage: "stage1", teacherSection: "club" });
  assert.equal(club.code, 403);
  assert.equal((await ctrl._internal.trainerClass({ role: "student" })).code, 403);
});

test("trainer submits: promote / stay / talk saved, dropout without reason + other class's student skipped", async () => {
  const trainer = { _id: id(), name: "Suresh", role: "teacher", language: "English", teacherStage: "stage1", teacherSection: "B", mode: "online" };
  const kids = ["Ramesh", "Lokesh", "Ramu", "Rakesh"].map((name) => ({
    _id: id(),
    name,
    mode: "online",
    onlineSection: "B",
    englishAccess: on("stage1"),
    englishBatch: { stage1: "05:30 AM - 07:00 AM" },
  }));
  const saved = [];
  User.find = () => chain(kids);
  PromotionRequest.exists = async () => null; // nothing approved yet this month
  PromotionRequest.findOneAndUpdate = async (key, upd) => saved.push({ ...key, ...upd.$set });
  const out = await call(ctrl.submit, {
    user: trainer,
    body: {
      items: [
        { userId: kids[0]._id, decision: "promote" },
        { userId: kids[1]._id, decision: "promote" },
        { userId: kids[2]._id, decision: "talk", note: "parents want to discuss" },
        { userId: kids[3]._id, decision: "dropout", reason: "" },
        { userId: id(), decision: "stay" },
      ],
    },
  });
  assert.equal(out.code, 200);
  assert.equal(saved.length, 3);
  assert.deepEqual(saved.map((s) => s.decision), ["promote", "promote", "talk"]);
  assert.equal(saved[0].trainerName, "Suresh");
  assert.equal(saved[0].classSection, "B");
  assert.equal(saved[0].batchTime, "05:30 AM - 07:00 AM");
  assert.equal(out.body.skipped.length, 2);
  assert.match(out.body.skipped[0].reason, /why the student wants to drop out/);
});

test("admin approves: promote into Stream E3 of Stage 2 · reject · talk → stay · dropout opens material 1…N", async () => {
  const mkUser = (name, extra = {}) => ({
    _id: id(),
    name,
    role: "student",
    mode: "online",
    onlineSection: "B",
    englishAccess: on("stage1"),
    englishDone: on(),
    hindiAccess: on(),
    hindiDone: on(),
    englishBatch: { stage1: "05:30 AM - 07:00 AM" },
    hindiBatch: {},
    save: async function () {
      return this;
    },
    ...extra,
  });
  const users = { a: mkUser("Ramesh"), b: mkUser("Ramu"), c: mkUser("Rakesh"), d: mkUser("Lokesh") };
  const mkReq = (u, decision, extra = {}) => ({
    _id: id(),
    userId: u._id,
    studentName: u.name,
    trainerName: "Suresh",
    language: "English",
    stage: "stage1",
    classStage: "stage1",
    decision,
    status: "pending",
    reason: "",
    save: async function () {
      return this;
    },
    ...extra,
  });
  const reqs = [mkReq(users.a, "promote"), mkReq(users.b, "talk"), mkReq(users.c, "dropout", { reason: "Moved to another city" }), mkReq(users.d, "promote")];
  PromotionRequest.findById = async (x) => reqs.find((r) => String(r._id) === String(x)) || null;
  User.findById = async (x) => Object.values(users).find((u) => String(u._id) === String(x)) || null;
  const drops = [];
  Dropout.create = async (row) => (drops.push(row), row);

  const out = await call(ctrl.decide, {
    user: { name: "Admin", role: "admin" },
    body: {
      items: [
        { id: reqs[0]._id, action: "approve", toSection: "C" },
        { id: reqs[1]._id, action: "approve", decision: "stay" },
        { id: reqs[2]._id, action: "approve" },
        { id: reqs[3]._id, action: "reject" },
      ],
      note: "checked",
    },
  });
  assert.equal(out.code, 200);
  assert.equal(out.body.results.every((r) => r.ok), true, JSON.stringify(out.body.results));

  // Ramesh: Stage 2 · Stream E3, timing moved along, Stage 1 = material
  assert.equal(users.a.englishAccess.stage2, true);
  assert.equal(users.a.englishDone.stage1, true);
  assert.equal(users.a.onlineSection, "C");
  assert.equal(users.a.englishBatch.stage2, "05:30 AM - 07:00 AM");
  assert.equal(reqs[0].status, "approved");
  assert.equal(reqs[0].toStage, "stage2");
  assert.equal(reqs[0].toSection, "C");
  assert.match(out.body.results[0].result, /Stage 2 • Stream E3/);

  // Ramu (need to talk → admin chose stay): nothing changed
  assert.equal(users.b.englishAccess.stage1, true);
  assert.equal(reqs[1].finalDecision, "stay");

  // Rakesh: dropout with the trainer's reason, Stage 1 material open
  assert.equal(users.c.isDropout, true);
  assert.equal(users.c.englishDone.stage1, true);
  assert.equal(sa.anyOn(users.c.englishAccess), false);
  assert.equal(drops[0].reason, "Moved to another city");
  assert.match(drops[0].via, /Trainer Suresh/);

  // Lokesh: rejected → still Stage 1
  assert.equal(reqs[3].status, "rejected");
  assert.equal(users.d.englishAccess.stage1, true);

  // second click on the same request → "Already decided"
  const again = await call(ctrl.decide, { user: { name: "Admin" }, body: { items: [{ id: reqs[0]._id }] } });
  assert.equal(again.body.results[0].reason, "Already decided");
});

test("admin approve is refused when the student already moved", async () => {
  const u = { _id: id(), name: "Asha", role: "student", englishAccess: on("stage2"), englishDone: on("stage1"), save: async () => {} };
  const r = { _id: id(), userId: u._id, studentName: "Asha", language: "English", stage: "stage1", decision: "promote", status: "pending", save: async () => {} };
  PromotionRequest.findById = async () => r;
  User.findById = async () => u;
  const out = await call(ctrl.decide, { user: { name: "Admin" }, body: { items: [{ id: r._id }] } });
  assert.match(out.body.results[0].reason, /no longer in English Stage 1/);
  assert.equal(r.status, "pending");
});

test("stream load: students per stream of the next stage", async () => {
  User.aggregate = async () => [
    { _id: { mode: "online", section: "A" }, n: 22 },
    { _id: { mode: "online", section: "C" }, n: 9 },
    { _id: { mode: "offline", section: "None" }, n: 15 },
  ];
  User.find = () => chain([{ name: "Kiran", teacherSection: "C" }]);
  const out = await call(ctrl.streamLoad, { query: { language: "English", stage: "stage2" } });
  assert.equal(out.body.streams[0].students, 22);
  assert.equal(out.body.streams[2].students, 9);
  assert.deepEqual(out.body.streams[2].trainers, ["Kiran"]);
  assert.equal(out.body.offline, 15);
});

test("new routes need a login", async () => {
  const { app, io, stopCrons } = require("../index");
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const [method, path] of [
      ["GET", "/api/trainer/promotions/students"],
      ["POST", "/api/trainer/promotions"],
      ["GET", "/api/admin/promotion-requests"],
      ["POST", "/api/admin/promotion-requests/decide"],
      ["GET", "/api/admin/course-completed"],
      ["POST", "/api/admin/course-complete"],
    ]) {
      const r = await fetch(base + path, { method, headers: { "Content-Type": "application/json" }, body: method === "POST" ? "{}" : undefined });
      assert.equal(r.status, 401, `${method} ${path}`);
    }
  } finally {
    server.close();
    io.close();
    stopCrons();
  }
});

test("trainer list: grouped by timing, no phone numbers, shows what was already sent", async () => {
  const trainer = { _id: id(), name: "Suresh", role: "teacher", language: "English", teacherStage: "stage1", teacherSection: "B", mode: "online" };
  const k1 = { _id: id(), name: "Ramesh", phone: "9999999999", mode: "online", englishAccess: on("stage1"), englishBatch: { stage1: "05:30 AM - 07:00 AM" } };
  const k2 = { _id: id(), name: "Rakesh", mode: "online", englishAccess: on("stage1"), englishBatch: { stage1: "06:30 PM - 08:00 PM" } };
  User.find = () => chain([k1, k2]);
  const sent = { _id: id(), trainerId: trainer._id, userId: k1._id, studentName: "Ramesh", stage: "stage1", decision: "promote", status: "pending", month: "2026-12", createdAt: new Date() };
  PromotionRequest.find = () => chain([sent]);
  PromotionRequest.aggregate = async () => [{ _id: "2026-11", n: 4 }];
  const out = await call(ctrl.myStudents, { user: trainer });
  assert.equal(out.code, 200);
  assert.equal(out.body.isCurrent, true);
  assert.equal(out.body.history.length, 1);
  assert.ok(out.body.months.some((m) => m.month === "2026-11" && m.label === "November 2026"));
  // 📅 a past month → history only, no students to decide
  const past = await call(ctrl.myStudents, { user: trainer, query: { month: "2026-11" } });
  assert.equal(past.body.isCurrent, false);
  assert.equal(past.body.batches.length, 0);
  assert.equal(out.body.class.title, "English • Stage 1 • Stream E2");
  assert.equal(out.body.batches.length, 2);
  const ramesh = out.body.batches[0].students[0];
  assert.equal(ramesh.name, "Ramesh");
  assert.equal(ramesh.phone, undefined);
  assert.equal(ramesh.request.decision, "promote");
  assert.equal(out.body.batches[1].students[0].request, null);
});

test("admin list: grouped per trainer class with stages done, fees, still-in-stage", async () => {
  const uid = id();
  const tid = id();
  PromotionRequest.find = () => chain([
    { _id: id(), trainerId: tid, trainerName: "Suresh", language: "English", classStage: "stage1", classSection: "B", userId: uid, studentName: "Ramesh", stage: "stage1", decision: "promote", status: "pending" },
  ]);
  PromotionRequest.aggregate = async () => [{ _id: "promote", n: 1 }];
  User.find = () => chain([{ _id: uid, name: "Ramesh", phone: "9", mode: "online", onlineSection: "B", feeStatus: "paid", englishAccess: on("stage1"), englishDone: on() }]);
  const out = await call(ctrl.listRequests, { query: {} });
  assert.equal(out.code, 200);
  assert.equal(out.body.groups[0].title, "English • Stage 1 • Stream E2");
  assert.equal(out.body.groups[0].counts.promote, 1);
  const row = out.body.groups[0].rows[0];
  assert.equal(row.stillInStage, true);
  assert.equal(row.next, "stage2");
  assert.equal(row.student.feeStatus, "paid");
  assert.equal(out.body.summary.promote, 1);
});

test("trainer can't change a decision the admin already approved this month", async () => {
  const trainer = { _id: id(), name: "Suresh", role: "teacher", language: "English", teacherStage: "stage3", teacherSection: "C", mode: "online" };
  const kid = { _id: id(), name: "Sanjay", mode: "online", onlineSection: "C", englishAccess: on("stage3"), englishBatch: {} };
  User.find = () => chain([kid]);
  PromotionRequest.exists = async (q) => (q.status === "approved" ? { _id: "x" } : null);
  let wrote = 0;
  PromotionRequest.findOneAndUpdate = async () => wrote++;
  const out = await call(ctrl.submit, { user: trainer, body: { items: [{ userId: kid._id, decision: "promote" }] } });
  assert.equal(wrote, 0);
  assert.match(out.body.skipped[0].reason, /Already approved/);
});
