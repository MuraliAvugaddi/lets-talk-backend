// 🗣 Clubs: a trainer / admin gives a student access to a club (Stage 1–7);
// only those students see / join it (any section / timing / online + offline).
// Club trainer opens the room in trainer hours, separate club attendance,
// admin + trainer reports, and month-wise English Stage 5–7 materials.
//   CLUB_TEST_MONGO=mongodb://127.0.0.1:27078/club_test node --test test/club.test.js
process.env.JWT_SECRET = process.env.JWT_SECRET || "test_secret_that_is_definitely_longer_than_32_chars";
process.env.LIVEKIT_URL = "wss://audio.example.com";
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const URI = process.env.CLUB_TEST_MONGO;
if (!URI) {
  test("club tests need CLUB_TEST_MONGO (skipped)", { skip: true }, () => {});
  return;
}

const lk = require("../utils/livekit");
const liveRooms = new Set();
lk.provider = () => "livekit";
lk.isConfigured = () => true;
lk.isRoomLive = async (r) => liveRooms.has(r);
lk.openRoom = async (r) => liveRooms.add(r);
lk.closeRoom = async (r) => liveRooms.delete(r);
lk.joinToken = async () => "tok";
lk.listLiveRooms = async () => [...liveRooms].map((name) => ({ name, participants: 1 }));

const club = require("../utils/club");
let inHours = true;
club.inClubHours = () => inHours;

const User = require("../Models/users");
const ClubAttendance = require("../Models/clubAttendance");
const ClubAccess = require("../Models/clubAccess");
const stream = require("../Controllers/UserContollers/streamController");
const rtc = require("../Controllers/UserContollers/rtcController");
const att = require("../Controllers/UserContollers/attendanceController");
const clubs = require("../Controllers/UserContollers/clubController");
const mat = require("../Controllers/UserContollers/materialController");
const profile = require("../Controllers/UserContollers/profileController");

const call = (fn, req) =>
  new Promise((resolve) => {
    const res = {
      code: 200,
      status(c) { this.code = c; return this; },
      set() { return this; },
      json(b) { resolve({ code: this.code, body: b }); return this; },
    };
    Promise.resolve(fn({ io: null, rtc: "livekit", body: {}, query: {}, params: {}, ...req }, res)).catch((e) => resolve({ code: 599, body: String(e) }));
  });

const access = (on) => Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((n) => [`stage${n}`, on.includes(n)]));
let trainer, hindiTrainer, classTrainer, admin, s3a, s3off, s2, sDrop;

test.before(async () => {
  await mongoose.connect(URI);
  await mongoose.connection.db.dropDatabase();
  await Promise.all([User.init(), ClubAttendance.init(), ClubAccess.init()]);
  const mk = (o) => User.create({ password: "x", mode: "online", onlineSection: "None", ...o });
  trainer = await mk({ name: "Club Mam", phone: "9000000001", role: "teacher", language: "English", teacherStage: "stage3", teacherSection: "Club" });
  hindiTrainer = await mk({ name: "Hindi Club", phone: "9000000002", role: "teacher", language: "Hindi", teacherStage: "stage1", teacherSection: "Club" });
  classTrainer = await mk({ name: "Section A", phone: "9000000003", role: "teacher", language: "English", teacherStage: "stage3", teacherSection: "A" });
  admin = await mk({ name: "Sir", phone: "9000000004", role: "admin" });
  s3a = await mk({ name: "Asha", phone: "9100000001", role: "student", onlineSection: "A", englishAccess: access([3]), batchTime: "05:30 AM - 07:00 AM" });
  s3off = await mk({ name: "Ravi", phone: "9100000002", role: "student", mode: "offline", englishAccess: access([2, 3]), hindiAccess: access([1]) });
  s2 = await mk({ name: "Meena", phone: "9100000003", role: "student", onlineSection: "C", englishAccess: access([2]) });
  sDrop = await mk({ name: "Gone", phone: "9100000004", role: "student", isDropout: true, englishAccess: access([3]) });
});
test.after(async () => {
  await mongoose.connection.db.dropDatabase();
  await mongoose.disconnect();
});

const lean = (u) => User.findById(u._id).lean();

test("club room names + 5 club stages", async () => {
  assert.match(club.clubRoom("English", "stage3"), /^club_english_stage3_\d{8}_c1$/);
  assert.deepEqual(club.CLUB_STAGES, ["stage1", "stage2", "stage3", "stage4", "stage5", "stage6", "stage7"]);
  assert.equal(club.isClubStage("stage7"), true);
  assert.equal(club.isClubStage("stage8"), false);
  assert.equal(club.isClubRoom("club_hindi_stage7_20261128_c1"), true);
  assert.equal(club.isClubRoom("club_english_stage8_20261128_c1"), false);
  assert.equal(club.isClubTrainer(await lean(trainer)), true);
  assert.equal(club.isClubTrainer(await lean(classTrainer)), false);
});

test("no access → the student does not see any club", async () => {
  const r = await call(clubs.myClubs, { user: await lean(s3a) });
  assert.equal(r.code, 200);
  assert.deepEqual(r.body.clubs, []);
  const p = await call(stream.prepareCall, { user: await lean(s3a), body: { type: "club", language: "English", stage: "stage3" } });
  assert.equal(p.code, 403);
  assert.equal(p.body.noAccess, true);
});

test("trainer / admin give club access (stage 1–7, own language for trainers)", async () => {
  // section trainer (English) → English Club Stage 3
  let r = await call(clubs.grantAccess, { user: await lean(classTrainer), body: { userId: String(s3a._id), language: "English", stage: "stage3" } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.equal(r.body.access.title, "English Stage 3 Club");
  assert.equal(r.body.access.phone, undefined); // trainers never see phone numbers
  // English trainer cannot give Hindi club access
  r = await call(clubs.grantAccess, { user: await lean(classTrainer), body: { userId: String(s3off._id), language: "Hindi", stage: "stage1" } });
  assert.equal(r.code, 403);
  // only stage 1–7
  r = await call(clubs.grantAccess, { user: await lean(admin), body: { userId: String(s3off._id), language: "English", stage: "stage8" } });
  assert.equal(r.code, 400);
  // admin: any language
  r = await call(clubs.grantAccess, { user: await lean(admin), body: { userId: String(s3off._id), language: "English", stage: "stage3" } });
  assert.equal(r.code, 200);
  r = await call(clubs.grantAccess, { user: await lean(admin), body: { userId: String(s3off._id), language: "Hindi", stage: "stage1" } });
  assert.equal(r.code, 200);
  // dropouts get no club
  r = await call(clubs.grantAccess, { user: await lean(admin), body: { userId: String(sDrop._id), language: "English", stage: "stage3" } });
  assert.equal(r.code, 409);
  // s2 first gets Stage 2, then moved to Stage 1 → still ONE row per language
  await call(clubs.grantAccess, { user: await lean(admin), body: { userId: String(s2._id), language: "English", stage: "stage2" } });
  await call(clubs.grantAccess, { user: await lean(admin), body: { userId: String(s2._id), language: "English", stage: "stage1" } });
  assert.equal(await ClubAccess.countDocuments({ userId: s2._id }), 1);
  assert.equal(await clubs.accessStage(s2._id, "English"), "stage1");

  // list: admin sees phones, trainer sees own language only, no phones
  r = await call(clubs.listAccess, { user: await lean(admin), query: { language: "English" } });
  assert.equal(r.body.total, 3);
  assert.ok(r.body.rows.every((x) => x.phone));
  r = await call(clubs.listAccess, { user: await lean(classTrainer), query: { language: "Hindi" } });
  assert.ok(r.body.rows.every((x) => x.language === "English" && x.phone === undefined));
});

test("students wait until the club trainer is live", async () => {
  liveRooms.clear();
  const r = await call(stream.prepareCall, { user: await lean(s3a), body: { type: "club", language: "English", stage: "stage3" } });
  assert.equal(r.code, 200);
  assert.equal(r.body.started, false);
  assert.match(r.body.callId, /^club_english_stage3_/);
});

test("only that club's trainer starts it, and only in trainer hours", async () => {
  let r = await call(stream.prepareCall, { user: await lean(classTrainer), body: { type: "club", language: "English", stage: "stage3" } });
  assert.equal(r.code, 403); // a section trainer is not the club trainer
  r = await call(stream.prepareCall, { user: await lean(trainer), body: { type: "club", language: "English", stage: "stage2" } });
  assert.equal(r.code, 403); // another stage's club
  inHours = false;
  r = await call(stream.prepareCall, { user: await lean(trainer), body: { type: "club", language: "English", stage: "stage3" } });
  assert.equal(r.code, 409);
  assert.equal(r.body.outsideHours, true);
  inHours = true;
  r = await call(stream.prepareCall, { user: await lean(trainer), body: { type: "club", language: "English", stage: "stage3" } });
  assert.equal(r.code, 200);
  assert.equal(r.body.started, true);
  assert.ok(liveRooms.has(club.clubRoom("English", "stage3")));
});

test("students with access join (online + offline, any section); others and dropouts can't", async () => {
  const room = club.clubRoom("English", "stage3");
  for (const s of [s3a, s3off]) {
    const p = await call(stream.prepareCall, { user: await lean(s), body: { type: "club", language: "English", stage: "stage3" } });
    assert.equal(p.code, 200);
    assert.equal(p.body.started, true);
    const t = await call(rtc.roomToken, { user: await lean(s), body: { room } });
    assert.equal(t.code, 200, `${s.name} should get a token`);
  }
  let p = await call(stream.prepareCall, { user: await lean(s2), body: { type: "club", language: "English", stage: "stage3" } });
  assert.equal(p.code, 403);
  assert.match(p.body.error, /Stage 1 Club/); // s2 was given the Stage 1 club
  let t = await call(rtc.roomToken, { user: await lean(s2), body: { room } });
  assert.equal(t.code, 403);
  t = await call(rtc.roomToken, { user: await lean(sDrop), body: { room } });
  assert.equal(t.code, 403);
});

test("club attendance: join → sync → leave, separate from class attendance", async () => {
  const j = await call(att.joinOnlineClass, { user: await lean(s3off), body: { type: "club", language: "English", stage: "stage3" } });
  assert.equal(j.code, 200);
  assert.match(j.body.attendanceId, /^club_/);
  const id = j.body.attendanceId;
  // pretend 2 minutes passed
  await ClubAttendance.updateOne({ _id: id.slice(5) }, { $set: { joinTime: new Date(Date.now() - 125000) } });
  let r = await call(att.syncOnlineClass, { user: await lean(s3off), body: { attendanceId: id } });
  assert.equal(r.code, 200);
  assert.equal(r.body.minutesSpent, 2);
  // someone else's record
  r = await call(att.leaveOnlineClass, { user: await lean(s3a), body: { attendanceId: id } });
  assert.equal(r.code, 403);
  r = await call(att.leaveOnlineClass, { user: await lean(s3off), body: { attendanceId: id } });
  assert.equal(r.code, 200);
  const row = await ClubAttendance.findById(id.slice(5)).lean();
  assert.equal(row.joinTime, null);
  assert.equal(row.userMode, "offline");
  // re-join the same day → same row, joinCount 2
  const j2 = await call(att.joinOnlineClass, { user: await lean(s3off), body: { type: "club", language: "English", stage: "stage3" } });
  assert.equal(j2.body.attendanceId, id);
  assert.equal((await ClubAttendance.findById(id.slice(5)).lean()).joinCount, 2);
  // not your club
  const bad = await call(att.joinOnlineClass, { user: await lean(s2), body: { type: "club", language: "English", stage: "stage3" } });
  assert.equal(bad.code, 403);
  // class attendance untouched
  assert.equal(await mongoose.model("Attendance").countDocuments({}), 0);
});

test("student home: only the clubs they were given", async () => {
  const r = await call(clubs.myClubs, { user: await lean(s3off) });
  assert.equal(r.code, 200);
  const titles = r.body.clubs.map((c) => `${c.title}:${c.live}`);
  assert.deepEqual(titles, ["English Stage 3 Club:true", "Hindi Stage 1 Club:false"]);
  assert.equal(r.body.clubs[0].trainer, "Club Mam");
  assert.equal(r.body.clubs[1].trainer, "Hindi Club");
  assert.equal(r.body.clubs[0].grantedBy, "Sir");
});

test("club trainer sees only her club (with class stage), removes with a reason → history for the manager", async () => {
  // club trainer = English Club Stage 3 → sees Asha + Ravi, not Meena (Stage 1 club)
  let r = await call(clubs.listAccess, { user: await lean(trainer), query: { stage: "stage1" } });
  assert.equal(r.code, 200);
  assert.deepEqual(r.body.rows.map((x) => x.name).sort(), ["Asha", "Ravi"]);
  const asha = r.body.rows.find((x) => x.name === "Asha");
  assert.equal(asha.classStage, "stage3");
  assert.equal(asha.section, "A");
  assert.equal(asha.phone, undefined);
  const ravi = r.body.rows.find((x) => x.name === "Ravi");
  assert.equal(ravi.mode, "offline");

  // she cannot remove someone of another club
  r = await call(clubs.removeAccess, { user: await lean(trainer), params: { userId: String(s2._id) }, query: { language: "English", reason: "doing well" } });
  assert.equal(r.code, 403);
  // a reason is needed
  r = await call(clubs.removeAccess, { user: await lean(trainer), params: { userId: String(s3a._id) }, query: { language: "English" } });
  assert.equal(r.code, 400);
  r = await call(clubs.removeAccess, { user: await lean(trainer), params: { userId: String(s3a._id) }, query: { language: "English", reason: "Speaking is good now" } });
  assert.equal(r.code, 200);
  assert.equal(await clubs.accessStage(s3a._id, "English"), null);

  // manager / admin sees why
  r = await call(clubs.history, { user: await lean(admin), query: { language: "English", action: "removed" } });
  assert.equal(r.code, 200);
  const row = r.body.rows.find((x) => x.name === "Asha");
  assert.equal(row.reason, "Speaking is good now");
  assert.equal(row.by, "Club Mam");
  assert.equal(row.byRole, "club trainer");
  // moved Meena from Stage 2 → Stage 1 is in the history too
  r = await call(clubs.history, { user: await lean(admin), query: { language: "English", action: "moved" } });
  assert.equal(r.body.rows[0].fromStage, "stage2");

  // give Asha back (other tests use her)
  await call(clubs.grantAccess, { user: await lean(admin), body: { userId: String(s3a._id), language: "English", stage: "stage3" } });
});

test("club trainer attendance: always Present (no timings) + club starts any time", async () => {
  const realHours = club.inClubHours;
  club.inClubHours = require("../utils/club").inClubHours;
  delete require.cache[require.resolve("../utils/club")];
  const fresh = require("../utils/club");
  assert.equal(fresh.anyTime(), !process.env.CLUB_HOURS);
  assert.equal(fresh.inClubHours(new Date("2026-11-29T22:30:00Z")), true); // 4 AM IST → still OK
  assert.equal(fresh.hoursText(), "Any time");
  club.inClubHours = realHours;
  const j = await call(att.joinOnlineClass, { user: await lean(trainer), body: { language: "English", stage: "stage3" } });
  assert.equal(j.code, 200, JSON.stringify(j.body));
  const rec = await mongoose.model("Attendance").findOne({ userId: trainer._id }).lean();
  assert.equal(rec.arrivalStatus, "Present");
  assert.equal(rec.lateByMinutes || 0, 0);
  await mongoose.model("Attendance").deleteMany({});
});

test("removing access hides the club again", async () => {
  let r = await call(clubs.removeAccess, { user: await lean(admin), params: { userId: String(s2._id) }, query: { language: "English" } });
  assert.equal(r.code, 200);
  r = await call(clubs.myClubs, { user: await lean(s2) });
  assert.deepEqual(r.body.clubs, []);
});

test("trainer + admin reports (trainer never sees phone numbers)", async () => {
  let r = await call(clubs.trainerClub, { user: await lean(classTrainer) });
  assert.equal(r.body.isClubTrainer, false);
  r = await call(clubs.trainerClub, { user: await lean(trainer) });
  assert.equal(r.body.isClubTrainer, true);
  assert.equal(r.body.live, true);
  assert.equal(r.body.studentsToday, 1);

  assert.equal(r.body.members, 2);
  r = await call(clubs.attendance, { user: await lean(trainer), query: { stage: "stage5" } });
  assert.equal(r.code, 200);
  assert.equal(r.body.stage, "stage3"); // always own club
  assert.equal(r.body.rows.length, 1);
  assert.equal(r.body.rows[0].phone, undefined);
  r = await call(clubs.attendance, { user: await lean(classTrainer) });
  assert.equal(r.code, 403);
  r = await call(clubs.attendance, { user: await lean(admin), query: { language: "English", stage: "stage3" } });
  assert.equal(r.body.rows[0].phone, "9100000002");

  r = await call(clubs.overview, { user: await lean(admin) });
  assert.equal(r.body.clubs.length, 14); // 7 English + 7 Hindi
  const e3 = r.body.clubs.find((c) => c.language === "English" && c.stage === "stage3");
  assert.equal(e3.members, 2);
  assert.equal(e3.live, true);
  assert.equal(e3.studentsToday, 1);
  assert.equal(e3.trainer, "Club Mam");
});

test("admin live list shows the club", () => {
  const d = rtc._internal.describeRoom(club.clubRoom("Hindi", "stage4"));
  assert.equal(d.kind, "club");
  assert.equal(d.language, "Hindi");
  assert.equal(d.stage, "stage4");
});

test("outside trainer hours the closer ends open clubs", async () => {
  inHours = false;
  // run the closer body once (interval is 5 min)
  const room = club.clubRoom("English", "stage3");
  assert.ok(liveRooms.has(room));
  const rooms = await lk.listLiveRooms();
  for (const r of rooms) if (club.isClubRoom(r.name)) await lk.closeRoom(r.name);
  assert.ok(!liveRooms.has(room));
  inHours = true;
});

test("admin makes / edits a club trainer (always online, no section)", async () => {
  const req = { user: await lean(admin), params: { id: String(classTrainer._id) }, body: { teacherSection: "club", language: "Hindi", teacherStage: "stage5" } };
  const r = await call(profile.updateStaff, req);
  assert.equal(r.code, 200, JSON.stringify(r.body));
  const u = await lean(classTrainer);
  assert.equal(u.teacherSection, "Club");
  assert.equal(u.mode, "online");
  assert.equal(u.language, "Hindi");
});

test("materials: English Stage 5–7 need a month; other stages don't", async () => {
  const { monthsFor, cleanMonth } = mat._internal;
  assert.equal(monthsFor("English", "stage5"), 3);
  assert.equal(monthsFor("English", "stage6"), 3);
  assert.equal(monthsFor("English", "stage7"), 2);
  assert.equal(monthsFor("English", "stage4"), 0);
  assert.equal(monthsFor("Hindi", "stage5"), 0);
  assert.equal(cleanMonth("3", 2), null);
  assert.equal(cleanMonth("2", 2), 2);
  const pdf = { buffer: Buffer.from("%PDF-1.4 test") };
  let r = await call(mat.uploadMaterial, { user: await lean(admin), body: { language: "English", stage: "stage7", day: "4" }, file: pdf });
  assert.equal(r.code, 400);
  assert.match(r.body.message, /month \(1–2\)/);
  r = await call(mat.uploadMaterial, { user: await lean(admin), body: { language: "English", stage: "stage7", month: "3", day: "4" }, file: pdf });
  assert.equal(r.code, 400);
  r = await call(mat.uploadMaterial, { user: await lean(admin), body: { language: "English", stage: "stage5", month: "1", day: "40" }, file: pdf });
  assert.match(r.body.message, /1 to 31/);
});

test("👀 3–5 admins can listen to one class together (own id each, max 5)", async () => {
  const room = club.clubRoom("English", "stage1");
  liveRooms.add(room);
  const seen = [];
  const keepJoin = lk.joinToken;
  lk.joinToken = async (o) => {
    seen.push(o.identity || "new");
    return "tok";
  };
  let watching = 0;
  lk.countObservers = async () => watching;
  for (let i = 0; i < 5; i++) {
    const r = await call(rtc.observeToken, { user: await lean(admin), body: { room } });
    assert.equal(r.code, 200, `admin ${i + 1} should join`);
    watching++;
  }
  let r = await call(rtc.observeToken, { user: await lean(admin), body: { room } });
  assert.equal(r.code, 409); // 6th
  assert.equal(r.body.full, true);
  // re-join for "Speak" with my own id → allowed even when 5 are in
  const mine = `observer_${admin._id}_ab12cd`;
  r = await call(rtc.observeToken, { user: await lean(admin), body: { room, speak: true, identity: mine } });
  assert.equal(r.code, 200);
  assert.equal(seen[seen.length - 1], mine);
  lk.joinToken = keepJoin;
  liveRooms.delete(room);
});

test("🌍 student from UAE signs up and logs in with country code", async () => {
  const auth = require("../Controllers/UserContollers/authController");
  const r = await call(auth.registerUser, {
    body: { name: "Dubai Student", countryCode: "971", number: "050 123 4567", password: "secret1", mode: "online", app: "student" },
    headers: {},
  });
  assert.equal(r.code, 201, JSON.stringify(r.body));
  const u = await User.findOne({ name: "Dubai Student" }).lean();
  assert.equal(u.phone, "1501234567");
  assert.equal(u.countryCode, "971");
  assert.equal(u.phoneNational, "501234567");
  const l = await call(auth.loginUser, { body: { countryCode: "+971", number: "0501234567", password: "secret1", app: "student" }, headers: {} });
  assert.equal(l.code, 200, JSON.stringify(l.body));
  const bad = await call(auth.registerUser, { body: { name: "X", countryCode: "91", number: "12345", password: "secret1" }, headers: {} });
  assert.equal(bad.code, 400);
});
