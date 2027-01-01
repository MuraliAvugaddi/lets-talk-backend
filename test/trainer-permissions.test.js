// 🕐 Trainer permissions (hours out) + 🌴 leaves
process.env.JWT_SECRET = "test_secret_that_is_definitely_longer_than_32_chars";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/never-used";
const test = require("node:test");
const assert = require("node:assert/strict");
const TrainerLeave = require("../Models/trainerLeave");
const ctl = require("../Controllers/UserContollers/trainerLeaveController");
const { cleanTime, atIST, label12, hoursText, totalsOf } = ctl._internal;

const res = () => {
  const r = { code: 200, body: null };
  r.status = (c) => ((r.code = c), r);
  r.json = (b) => ((r.body = b), r);
  return r;
};

test("times: 5 PM / 17:00 / 5:30 pm", () => {
  assert.equal(cleanTime("5:00 PM"), "17:00");
  assert.equal(cleanTime("17:00"), "17:00");
  assert.equal(cleanTime("5:30 pm"), "17:30");
  assert.equal(cleanTime("12 am"), "00:00");
  assert.equal(cleanTime("25:00"), null);
  assert.equal(label12("18:20"), "6:20 PM");
  // 01-01-2027 17:00 IST = 11:30 UTC
  assert.equal(atIST("01-01-2027", "17:00").toISOString(), "2027-01-01T11:30:00.000Z");
  assert.equal(hoursText(80), "1h 20m");
});

test("month totals: out 5:00 → back 6:20 = 1h 20m, leaves 1.5 days", () => {
  const t = totalsOf([
    { kind: "permission", status: "done", minutes: 80 },
    { kind: "permission", status: "done", minutes: 40 },
    { kind: "permission", status: "rejected", minutes: 0 },
    { kind: "leave", status: "approved", days: 1 },
    { kind: "leave", status: "approved", days: 0.5 },
  ]);
  assert.equal(t.permissionMinutes, 120);
  assert.equal(t.permissions, 2);
  assert.equal(t.permissionText, "2h");
  assert.equal(t.leaveDays, 1.5);
});

test("trainer must write a reason and a time", async () => {
  const r = res();
  await ctl.requestPermission({ body: { reason: "", fromTime: "5 PM" }, user: { _id: "u1" } }, r, (e) => { throw e; });
  assert.equal(r.code, 400);
  const r2 = res();
  await ctl.requestPermission({ body: { reason: "bank", fromTime: "later" }, user: { _id: "u1" } }, r2, (e) => { throw e; });
  assert.equal(r2.code, 400);
});

test("manager: Back before Out is refused, Back after counts minutes", async () => {
  const outAt = atIST("01-01-2027", "17:00");
  const doc = { _id: "507f1f77bcf86cd799439011", userId: "u1", kind: "permission", status: "out", outAt, save: async () => {} };
  const orig = TrainerLeave.findById;
  TrainerLeave.findById = async () => doc;
  try {
    const bad = res();
    // "16:00" on today's date — if today is not 01-01-2027 this is still after outAt, so force the check:
    doc.outAt = new Date(Date.now() + 3600e3);
    await ctl.markBack({ params: { id: doc._id }, body: {}, user: { name: "Jansi" } }, bad, (e) => { throw e; });
    assert.equal(bad.code, 400);

    doc.outAt = new Date(Date.now() - 80 * 60000); // went out 80 minutes ago
    const ok = res();
    await ctl.markBack({ params: { id: doc._id }, body: {}, user: { name: "Jansi" } }, ok, (e) => { throw e; });
    assert.equal(ok.code, 200);
    assert.equal(doc.status, "done");
    assert.equal(doc.minutes, 80);
    assert.equal(ok.body.permission.timeText, "1h 20m");
  } finally {
    TrainerLeave.findById = orig;
  }
});

test("one trainer, 3 months: per-month hours out + leave days, approved-not-out not counted", async () => {
  const TL = require("../Models/trainerLeave");
  const ctl = require("../Controllers/UserContollers/trainerLeaveController");
  const saved = TL.find;
  let asked;
  TL.find = (q) => {
    asked = q;
    return {
      sort: () => ({
        lean: async () => [
          { kind: "permission", status: "done", minutes: 80, date: "05-11-2026", month: "2026-11" },
          { kind: "permission", status: "approved", minutes: 0, date: "06-11-2026", month: "2026-11" },
          { kind: "leave", status: "approved", days: 1, date: "10-12-2026", month: "2026-12" },
          { kind: "permission", status: "done", minutes: 8, date: "01-01-2027", month: "2027-01" },
        ],
      }),
    };
  };
  try {
    const r = { code: 200 };
    r.status = (c) => ((r.code = c), r);
    r.json = (b) => ((r.body = b), r);
    await ctl.trainerRange({ params: { id: "64b000000000000000000009" }, query: { from: "2026-11", to: "2027-01" } }, r, (e) => {
      throw e;
    });
    assert.deepEqual(asked.month.$in, ["2026-11", "2026-12", "2027-01"]);
    assert.equal(r.body.totals.permissionMinutes, 88);
    assert.equal(r.body.totals.permissions, 2);
    assert.equal(r.body.totals.leaveDays, 1);
    assert.equal(r.body.months[0].totals.permissionMinutes, 80);
    assert.equal(r.body.months[1].totals.leaveDays, 1);
    assert.equal(r.body.days.length, 3);
  } finally {
    TL.find = saved;
  }
});