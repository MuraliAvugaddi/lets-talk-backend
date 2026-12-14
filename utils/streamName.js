// 🧩 Section letters are stored as A–E (database stays the same).
// People see them as STREAMS: A → "Stream E1", B → "Stream E2" … E → "Stream E5".
const letter = (s) =>
  String(s || "")
    .replace(/section|stream/gi, "")
    .trim()
    .toUpperCase();

/** "A" → "E1" ("" when there is no stream) */
const streamShort = (s) => {
  const v = letter(s);
  if (/^[A-E]$/.test(v)) return `E${v.charCodeAt(0) - 64}`;
  if (/^E[1-5]$/.test(v)) return v;
  return v && v !== "NONE" ? v : "";
};

/** "A" → "Stream E1" */
const streamName = (s) => {
  const v = streamShort(s);
  return v ? `Stream ${v}` : "";
};

module.exports = { streamName, streamShort };
