// =====================================================
// 🔁 IDEMPOTENCY — pressing a button twice acts ONCE
//
// The app sends a header with one random id per button press:
//     Idempotency-Key: 7f3c9a1e-…
// • 1st request with that key → runs normally, its answer is saved (24 h)
// • same key again, first one finished → the SAME answer is sent back, nothing runs again
// • same key again while the first is still running → 409 "already processing"
// No header → works exactly as before (old app versions are fine).
//
// Use on routes that create / pay / submit:
//     router.post("/fee/upload", requireAuth(), idempotent(), handler)
// =====================================================
const IdempotencyKey = require("../Models/idempotencyKey");

const KEY_RE = /^[A-Za-z0-9_\-:.]{8,100}$/;

const idempotent = () => async (req, res, next) => {
  const key = String(req.get("Idempotency-Key") || "").trim();
  if (!key) return next(); // old apps: no protection, no change
  if (!KEY_RE.test(key)) return res.status(400).json({ message: "Bad Idempotency-Key" });

  const userId = req.user ? String(req.user._id) : `ip:${req.ip}`;
  const route = `${req.method} ${req.baseUrl || ""}${req.route ? req.route.path : req.path}`;

  let saved = null;
  try {
    await IdempotencyKey.create({ key, userId, route });
  } catch (e) {
    if (!e || e.code !== 11000) return next(); // database trouble → don't block the user
    saved = await IdempotencyKey.findOne({ userId, key }).lean();
  }

  if (saved) {
    if (saved.route !== route) return res.status(422).json({ message: "This Idempotency-Key was used for a different action" });
    if (saved.state === "running") {
      return res.status(409).json({ message: "Already processing this — please wait a moment", processing: true });
    }
    res.set("Idempotent-Replay", "true");
    return res.status(saved.status || 200).json(saved.body);
  }

  // first time → remember the answer when it is sent
  const json = res.json.bind(res);
  res.json = (body) => {
    const status = res.statusCode;
    let plain = null;
    try {
      plain = JSON.parse(JSON.stringify(body === undefined ? null : body)); // plain JSON (no Mongoose docs)
    } catch (_) {}
    const done =
      status < 400 // success is remembered; an error (login expired, server down) may be tried again
        ? IdempotencyKey.updateOne({ userId, key }, { $set: { state: "done", status, body: plain } })
        : IdempotencyKey.deleteOne({ userId, key });
    done.catch(() => {});
    return json(body);
  };
  // the request died without an answer → let the next try run
  res.on("close", () => {
    if (!res.writableEnded) IdempotencyKey.deleteOne({ userId, key, state: "running" }).catch(() => {});
  });
  next();
};

module.exports = { idempotent };
