// 🎧 Sir's special class: students / trainers join as LISTENERS (no mic track),
// a student gets mic permission only when Sir allows them.
process.env.LIVEKIT_API_KEY = "k";
process.env.LIVEKIT_API_SECRET = "secret_secret_secret_secret_secret_42";
process.env.LIVEKIT_URL = "wss://audio.example";
process.env.LIVEKIT_HOST = process.env.LIVEKIT_HOST || "https://audio.example";
const test = require("node:test");
const assert = require("node:assert/strict");
const sdk = require("livekit-server-sdk");

const updates = [];
let people = [];
sdk.RoomServiceClient.prototype.listParticipants = async () => people;
sdk.RoomServiceClient.prototype.updateParticipant = async (room, id, opts) => {
  updates.push({ id, canPublish: opts.permission.canPublish });
  return {};
};
sdk.RoomServiceClient.prototype.updateRoomMetadata = async () => ({});

const lk = require("../utils/livekit");
const grants = async (tok) => JSON.parse(Buffer.from(tok.split(".")[1], "base64url").toString()).video;

test("listener token has no mic; allowed student gets mic", async () => {
  const room = "assembly_t1_20261228_v3";
  const t1 = await lk.joinToken({ userId: "s1", name: "S1", room, staff: false, listener: true, speak: false });
  const g1 = await grants(t1);
  assert.equal(g1.canPublish, false);
  assert.equal(g1.canPublishData, true); // raise hand / chat still work
  assert.equal(g1.canSubscribe, true);
  // normal class token unchanged
  const t2 = await lk.joinToken({ userId: "s1", name: "S1", room: "english_stage1_seca_class_20261228_v3", staff: false });
  assert.equal((await grants(t2)).canPublish, true);
  assert.equal(lk.mayTalk(room, "s1"), false); // no rules yet → locked
});

test("Sir allows one student → only that student gets mic; host / observers untouched", async () => {
  const room = "assembly_t2_20261228_v3";
  people = [
    { identity: "s1", metadata: '{"role":"user"}', permission: { canPublish: false } },
    { identity: "s2", metadata: '{"role":"user"}', permission: { canPublish: false } },
    { identity: "sir", metadata: '{"role":"admin"}', permission: { canPublish: true } },
    { identity: "observer_m1_ab", metadata: '{"role":"observer"}', permission: { canPublish: false } },
  ];
  updates.length = 0;
  const custom = { state: JSON.stringify({ micLocked: true, allowed: ["s2"], assembly: true }) };
  const r = await lk.applyAssemblyMics(room, custom);
  assert.equal(r.changed, 1);
  assert.deepEqual(updates, [{ id: "s2", canPublish: true }]);
  await new Promise((res) => setTimeout(res, 20)); // bus delivers to this worker
  assert.equal(lk.mayTalk(room, "s2"), true);
  assert.equal(lk.mayTalk(room, "s1"), false);
  // Sir takes the mic back
  people[1].permission.canPublish = true;
  updates.length = 0;
  await lk.applyAssemblyMics(room, { state: JSON.stringify({ micLocked: true, allowed: [] }) });
  assert.deepEqual(updates, [{ id: "s2", canPublish: false }]);
});

test("👨‍🏫 trainers in Sir's class: mic always allowed, never taken by the lock, not muted by 'Mute everyone'", async () => {
  const room = "assembly_t3_20261229_v3";
  const tok = await lk.joinToken({ userId: "t1", name: "Trainer", room, staff: false, listener: false, role: "trainer" });
  const g = await grants(tok);
  assert.equal(g.canPublish, true);
  const meta = JSON.parse(JSON.parse(Buffer.from(tok.split(".")[1], "base64url").toString()).metadata);
  assert.equal(meta.role, "admin"); // old student apps: full volume + shown as trainer
  assert.equal(meta.sirTrainer, true);
  // Sir locks the mics → students lose it, the trainer keeps it
  people = [
    { identity: "s1", metadata: '{"role":"user"}', permission: { canPublish: true } },
    { identity: "t1", metadata: '{"role":"admin","sirTrainer":true}', permission: { canPublish: true } },
  ];
  updates.length = 0;
  await lk.applyAssemblyMics(room, { state: JSON.stringify({ micLocked: true, allowed: [] }) });
  assert.deepEqual(updates, [{ id: "s1", canPublish: false }]);
});

test("🔇 'Mute everyone' mutes students only — trainers and Sir keep talking", async () => {
  const muted = [];
  sdk.RoomServiceClient.prototype.mutePublishedTrack = async (room, id) => {
    muted.push(id);
    return {};
  };
  const { TrackType } = require("livekit-server-sdk");
  const talking = [{ type: TrackType.AUDIO, muted: false, sid: "TR_1" }];
  people = [
    { identity: "s1", metadata: '{"role":"user"}', tracks: talking },
    { identity: "t1", metadata: '{"role":"admin","sirTrainer":true}', tracks: talking },
    { identity: "sir", metadata: '{"role":"admin"}', tracks: talking },
  ];
  const n = await lk.muteAllExcept("assembly_t4_20261229_v3", "sir");
  assert.equal(n, 1);
  assert.deepEqual(muted, ["s1"]);
});
