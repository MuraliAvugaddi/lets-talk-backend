// ▶ manager starts a class → students of THAT class (online stream / offline) really join it
process.env.JWT_SECRET = "test_secret_that_is_definitely_longer_than_32_chars";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/never-used";
const test = require("node:test");
const assert = require("node:assert/strict");
const lk = require("../utils/livekit");
const cm = require("../utils/classMode");
const merges = { s: require("../Controllers/UserContollers/sectionMergeController"), h: require("../Controllers/UserContollers/hindiStageMergeController"), e: require("../Controllers/UserContollers/englishStageMergeController") };
const res = () => { const r = { code: 200 }; r.status = (c) => ((r.code = c), r); r.json = (b) => ((r.body = b), r); return r; };
for (const [lang, stage, sec, student, mode] of [
  ["English", "stage2", "A", { _id: "64b0000000000000000000a1", name: "Ravi", role: "student", mode: "online", onlineSection: "A" }],
  ["Hindi", "stage3", "", { _id: "64b0000000000000000000a2", name: "Sita", role: "student", mode: "online", onlineSection: "None" }],
  ["English", "stage2", "A", { _id: "64b0000000000000000000a3", name: "Off", role: "student", mode: "offline", onlineSection: "None" }, "offline"],
  ["Hindi", "stage3", "", { _id: "64b0000000000000000000a4", name: "OffH", role: "student", mode: "offline", onlineSection: "None" }, "offline"],
]) test(`manager starts ${lang} ${stage} ${sec} → ${student.mode} student ${student.name}`, async () => {
  const rooms = new Set();
  Object.assign(lk, { provider: () => "livekit", isConfigured: () => true, isRoomLive: async (n) => rooms.has(n), openRoom: async (n) => rooms.add(n) });
  cm.getModes = async () => ({});
  merges.s.effectiveSection = async (st, s) => ({ section: /^none$/i.test(String(s)) ? "None" : String(s || "").toUpperCase() });
  merges.e.effectiveEnglishStage = async (st) => ({ stage: st });
  merges.h.effectiveHindiStage = async (st) => ({ stage: st });
  delete require.cache[require.resolve("../Controllers/UserContollers/streamController")];
  const sc = require("../Controllers/UserContollers/streamController");
  const a = res();
  await sc.adminStart({ body: { language: lang, stage, section: sec, mode }, user: { name: "Jansi" } }, a);
  const s = res();
  await sc.prepareCall({ rtc: "livekit", user: student, body: { language: lang, stage: stage.replace("stage", "Stage "), section: (student.onlineSection || "a").toLowerCase(), type: "class" } }, s);
  console.log("   manager room:", a.body.room, "| student:", s.code, JSON.stringify(s.body));
  assert.equal(s.body.callId, a.body.room);
  assert.equal(s.body.started, true);
});
