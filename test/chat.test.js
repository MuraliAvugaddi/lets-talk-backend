// 💬 Stage chat: student ↔ own trainer ↔ manager, notes the student never sees,
// "solved" only for staff, promotion closes the old stage chat (history stays).
//   CLUB_TEST_MONGO=mongodb://127.0.0.1:27078/chat_test node --test test/chat.test.js
process.env.JWT_SECRET = process.env.JWT_SECRET || "test_secret_that_is_definitely_longer_than_32_chars";
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const URI = process.env.CLUB_TEST_MONGO ? process.env.CLUB_TEST_MONGO.replace(/\/[^/]*$/, "/chat_test") : "";
if (!URI) {
  test("chat tests need CLUB_TEST_MONGO (skipped)", { skip: true }, () => {});
  return;
}

// 🔔 capture push notifications instead of sending them
const push = require("../utils/push");
const pushed = [];
push.later = (fn) => fn();
push.toUsers = async (ids, msg) => {
  pushed.push({ ids: [].concat(ids).map(String), ...msg });
};

const User = require("../Models/users");
const ChatThread = require("../Models/chatThread");
const ChatMessage = require("../Models/chatMessage");
const chat = require("../Controllers/UserContollers/chatController");

const call = (fn, req) =>
  new Promise((resolve) => {
    const res = {
      code: 200,
      status(c) { this.code = c; return this; },
      set() { return this; },
      json(b) { resolve({ code: this.code, body: b }); return this; },
    };
    Promise.resolve(fn({ io: null, body: {}, query: {}, params: {}, ...req }, res)).catch((e) => resolve({ code: 599, body: String(e) }));
  });

const access = (on) => Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((n) => [`stage${n}`, on.includes(n)]));
let tA, tB, t2, mgr, asha, other;
const lean = (u) => User.findById(u._id).lean();
const sentTo = (u) => pushed.filter((p) => p.ids.includes(String(u._id)));

test.before(async () => {
  await mongoose.connect(URI);
  await mongoose.connection.db.dropDatabase();
  await Promise.all([User.init(), ChatThread.init(), ChatMessage.init()]);
  const mk = (o) => User.create({ password: "x", mode: "online", onlineSection: "None", ...o });
  tA = await mk({ name: "Trainer A", phone: "9000000011", role: "teacher", language: "English", teacherStage: "stage1", teacherSection: "A" });
  tB = await mk({ name: "Trainer B", phone: "9000000012", role: "teacher", language: "English", teacherStage: "stage1", teacherSection: "B" });
  t2 = await mk({ name: "Stage2 A", phone: "9000000013", role: "teacher", language: "English", teacherStage: "stage2", teacherSection: "A" });
  mgr = await mk({ name: "Online Manager", phone: "9000000014", role: "manager", mode: "online" });
  asha = await mk({ name: "Asha", phone: "9100000011", role: "student", onlineSection: "A", englishAccess: access([1]), batchTime: "05:30 AM - 07:00 AM" });
  other = await mk({ name: "Ravi", phone: "9100000012", role: "student", onlineSection: "B", englishAccess: access([1]) });
});
test.after(async () => {
  await mongoose.connection.db.dropDatabase();
  await mongoose.disconnect();
});

let thread;

test("student: one chat for the current stage, trainer of her section", async () => {
  const r = await call(chat.mine, { user: await lean(asha) });
  assert.equal(r.code, 200);
  assert.equal(r.body.chats.length, 1);
  thread = r.body.chats[0];
  assert.equal(thread.stage, "stage1");
  assert.deepEqual(thread.trainerNames, ["Trainer A"]);
  assert.equal(thread.status, undefined); // student never sees status
});

test("student writes → only her own trainer gets it (not Trainer B, not manager)", async () => {
  pushed.length = 0;
  const s = await call(chat.send, { user: await lean(asha), params: { id: thread.id }, body: { text: "I can't attend class for one week" } });
  assert.equal(s.code, 201, JSON.stringify(s.body));
  assert.equal(sentTo(tA).length, 1);
  assert.equal(sentTo(tB).length, 0);
  assert.equal(sentTo(mgr).length, 0);

  let l = await call(chat.trainerList, { user: await lean(tA) });
  assert.equal(l.body.chats.length, 1);
  assert.equal(l.body.chats[0].batchTime, "05:30 AM - 07:00 AM"); // 🕐 trainer sees the class timing
  assert.equal(l.body.chats[0].unread, 1);
  l = await call(chat.trainerList, { user: await lean(tB) });
  assert.equal(l.body.chats.length, 0);
  const no = await call(chat.getChat, { user: await lean(tB), params: { id: thread.id } });
  assert.equal(no.code, 403);
  const otherStudent = await call(chat.getChat, { user: await lean(other), params: { id: thread.id } });
  assert.equal(otherStudent.code, 403);
});

test("trainer can't decide → sends to manager → manager notified, reply reaches student + trainer", async () => {
  pushed.length = 0;
  // admin moves Asha to the 7:00 AM batch → staff see the NEW timing at once
  await User.updateOne({ _id: asha._id }, { $set: { "englishBatch.stage1": "07:00 AM - 08:30 AM" } });
  const e = await call(chat.escalate, { user: await lean(tA), params: { id: thread.id }, body: { note: "one week leave" } });
  assert.equal(e.code, 200);
  assert.equal(sentTo(mgr).length, 1);
  assert.equal(sentTo(asha).length, 0); // student is not told

  const m = await call(chat.managerList, { user: await lean(mgr), query: { status: "with_manager" } });
  assert.equal(m.body.chats.length, 1);
  assert.equal(m.body.chats[0].studentPhone, "9100000011"); // manager sees phone
  assert.equal(m.body.chats[0].batchTime, "07:00 AM - 08:30 AM"); // 🕐 manager sees the class timing

  pushed.length = 0;
  const r = await call(chat.send, { user: await lean(mgr), params: { id: thread.id }, body: { text: "OK, take care. Join back on Monday." } });
  assert.equal(r.code, 201);
  assert.equal(sentTo(asha).length, 1);
  assert.match(sentTo(asha)[0].title, /Manager replied/);

  const st = await call(chat.getChat, { user: await lean(asha), params: { id: thread.id } });
  assert.ok(st.body.messages.some((x) => x.role === "manager" && /Monday/.test(x.text)));
  const tr = await call(chat.getChat, { user: await lean(tA), params: { id: thread.id } });
  assert.ok(tr.body.messages.some((x) => x.role === "manager"));
  assert.equal(tr.body.chat.status, "with_manager");
});

test("manager note + solved: trainer sees them, student does NOT (no notification)", async () => {
  pushed.length = 0;
  await call(chat.send, { user: await lean(mgr), params: { id: thread.id }, body: { text: "I called him, all fine", internal: true } });
  const sv = await call(chat.solve, { user: await lean(mgr), params: { id: thread.id }, body: { note: "issue solved" } });
  assert.equal(sv.code, 200);
  assert.equal(sentTo(asha).length, 0);
  assert.ok(sentTo(tA).length >= 2);

  const st = await call(chat.getChat, { user: await lean(asha), params: { id: thread.id } });
  assert.ok(st.body.messages.every((x) => !x.internal));
  assert.ok(!st.body.messages.some((x) => /called him|solved/i.test(x.text)));
  assert.equal(st.body.chat.status, undefined);

  const tr = await call(chat.getChat, { user: await lean(tA), params: { id: thread.id } });
  assert.equal(tr.body.chat.status, "solved");
  assert.ok(tr.body.messages.some((x) => x.internal && /called him/.test(x.text)));
  assert.ok(tr.body.messages.some((x) => x.kind === "solved"));
  // student's view of the list never shows a manager note as the last text
  const mine = await call(chat.mine, { user: await lean(asha) });
  assert.doesNotMatch(mine.body.chats[0].lastText, /called him/);
});

test("trainer reply → student gets a notification; students can't write notes", async () => {
  pushed.length = 0;
  await call(chat.send, { user: await lean(tA), params: { id: thread.id }, body: { text: "Get well soon" } });
  assert.match(sentTo(asha)[0].title, /trainer replied/i);
  const s = await call(chat.send, { user: await lean(asha), params: { id: thread.id }, body: { text: "Thanks", internal: true } });
  assert.equal(s.body.message.internal, false);
  // student wrote again after "solved" → open again
  const t = await ChatThread.findById(thread.id).lean();
  assert.equal(t.status, "open");
});

test("promotion Stage 1 → 2: old chat stays (read-only), new Stage 2 chat with the new trainer", async () => {
  await User.updateOne({ _id: asha._id }, { $set: { englishAccess: access([2]) } });
  const r = await call(chat.mine, { user: await lean(asha) });
  assert.equal(r.body.chats.length, 1);
  assert.equal(r.body.chats[0].stage, "stage2");
  assert.deepEqual(r.body.chats[0].trainerNames, ["Stage2 A"]);
  assert.equal(r.body.old.length, 1);
  assert.equal(r.body.old[0].stage, "stage1");
  assert.equal(r.body.old[0].closed, true);

  const old = await call(chat.getChat, { user: await lean(asha), params: { id: thread.id } });
  assert.equal(old.code, 200);
  assert.equal(old.body.chat.canWrite, false);
  assert.ok(old.body.messages.length >= 3); // history kept
  const w = await call(chat.send, { user: await lean(asha), params: { id: thread.id }, body: { text: "hello?" } });
  assert.equal(w.code, 409);

  // old trainer: read-only in "old"
  const l = await call(chat.trainerList, { user: await lean(tA) });
  assert.equal(l.body.chats.length, 0);
  assert.equal(l.body.old.length, 1);
  const tw = await call(chat.send, { user: await lean(tA), params: { id: thread.id }, body: { text: "x" } });
  assert.equal(tw.code, 409);
});

test("badge counts", async () => {
  const s2 = (await call(chat.mine, { user: await lean(asha) })).body.chats[0];
  await call(chat.send, { user: await lean(asha), params: { id: s2.id }, body: { text: "New stage, hello!" } });
  const u = await call(chat.unreadCount, { user: await lean(t2) });
  assert.equal(u.body.unread, 1);
  await call(chat.getChat, { user: await lean(t2), params: { id: s2.id } }); // opened → read
  const u2 = await call(chat.unreadCount, { user: await lean(t2) });
  assert.equal(u2.body.unread, 0);
});

test("manager filters: language, online/offline, stage, section", async () => {
  let r = await call(chat.managerList, { user: await lean(mgr), query: { status: "all", section: "A", mode: "online", language: "English" } });
  assert.equal(r.code, 200);
  assert.ok(r.body.chats.length >= 1);
  assert.ok(r.body.chats.every((c) => c.section === "A" && c.mode === "online" && c.language === "English"));
  assert.ok(r.body.sections.includes("A"));
  r = await call(chat.managerList, { user: await lean(mgr), query: { mode: "offline" } });
  assert.equal(r.body.chats.length, 0);
  r = await call(chat.managerList, { user: await lean(mgr), query: { stage: "stage2" } });
  assert.ok(r.body.chats.every((c) => c.stage === "stage2"));
});

// ===============================================================
// ✉️ trainer / manager writes FIRST (student app unchanged)
// ===============================================================
test("trainer list of his students: only his class, no phone numbers, 'joined today'", async () => {
  const Attendance = require("../Models/attendance");
  const { dateKey } = require("../utils/time");
  const neha = await User.create({ name: "Neha", phone: "9100000013", password: "x", role: "student", mode: "online", onlineSection: "A", englishAccess: access([1]) });
  await User.create({ name: "Kiran", phone: "9100000014", password: "x", role: "student", mode: "online", onlineSection: "A", englishAccess: access([1]) });
  await Attendance.create({ userId: neha._id, userName: "Neha", userPhone: "9100000013", userMode: "online", language: "English", stage: "stage1", date: dateKey(), status: "Present", firstJoinAt: new Date() });

  const r = await call(chat.people, { user: await lean(tA) });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  const names = r.body.students.map((x) => x.name).sort();
  assert.deepEqual(names, ["Kiran", "Neha"]); // Ravi is section B, Asha moved to stage 2
  assert.ok(r.body.students.every((x) => x.phone === undefined)); // 🔒 no phone for trainers
  assert.equal(r.body.students.find((x) => x.name === "Neha").joinedToday, true);
  assert.equal(r.body.students.find((x) => x.name === "Kiran").joinedToday, false);

  const nj = await call(chat.people, { user: await lean(tA), query: { notJoined: "1" } });
  assert.deepEqual(nj.body.students.map((x) => x.name), ["Kiran"]);

  const b = await call(chat.people, { user: await lean(tB) });
  assert.deepEqual(b.body.students.map((x) => x.name), ["Ravi"]);
});

test("trainer starts a chat: 'why didn't you join?' → student gets it in her normal chat", async () => {
  const kiran = await User.findOne({ name: "Kiran" }).lean();
  const no = await call(chat.start, { user: await lean(tB), body: { studentId: String(kiran._id) } });
  assert.equal(no.code, 403); // not Trainer B's student

  const s = await call(chat.start, { user: await lean(tA), body: { studentId: String(kiran._id) } });
  assert.equal(s.code, 200, JSON.stringify(s.body));
  assert.equal(s.body.chat.stage, "stage1");
  pushed.length = 0;
  const m = await call(chat.send, { user: await lean(tA), params: { id: s.body.chat.id }, body: { text: "You didn't join today's class. Is everything OK?" } });
  assert.equal(m.code, 201);
  assert.match(sentTo(kiran)[0].title, /Message from your trainer/);

  // the student's existing app (GET /mine) shows it, unread
  const mine = await call(chat.mine, { user: kiran });
  assert.equal(mine.body.chats[0].id, s.body.chat.id);
  assert.equal(mine.body.chats[0].unread, 1);
  assert.match(mine.body.chats[0].lastText, /didn't join/);

  // she answers → trainer sees it; trainer can still send it to the manager
  await call(chat.send, { user: kiran, params: { id: s.body.chat.id }, body: { text: "Sorry sir, I was sick" } });
  const e = await call(chat.escalate, { user: await lean(tA), params: { id: s.body.chat.id }, body: { note: "sick" } });
  assert.equal(e.code, 200);
});

test("manager starts a chat with any student; sees phone; same chat the trainer sees", async () => {
  const p = await call(chat.people, { user: await lean(mgr), query: { q: "Ravi" } });
  assert.equal(p.body.students.length, 1);
  assert.equal(p.body.students[0].phone, "9100000012");
  const ravi = await User.findOne({ name: "Ravi" }).lean();
  const s = await call(chat.start, { user: await lean(mgr), body: { studentId: String(ravi._id) } });
  assert.equal(s.code, 200);
  pushed.length = 0;
  await call(chat.send, { user: await lean(mgr), params: { id: s.body.chat.id }, body: { text: "Please join from tomorrow" } });
  assert.match(sentTo(ravi)[0].title, /Message from the manager/);
  const l = await call(chat.trainerList, { user: await lean(tB) });
  assert.ok(l.body.chats.some((c) => c.id === s.body.chat.id));
});
