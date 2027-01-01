// =====================================================
// 📝 ADMISSIONS — new people who called / came to ask about the institute
//
// The manager writes what they talked about BEFORE the person has an account:
//   Priya • 9876543210 • B.Com 2nd year • "wants spoken English for interviews…"
//   English level ★★☆☆☆
// When Priya later creates her account with the SAME phone number, this is
// linked to her (userId) automatically → her journey report starts here.
// =====================================================
const mongoose = require("mongoose");

const noteSchema = new mongoose.Schema(
  {
    text: { type: String, required: true, trim: true, maxlength: 1000 },
    byName: { type: String, default: "" },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

const admissionSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    phone: { type: String, required: true, index: true }, // last 10 digits (same as the account's phone)
    education: { type: String, default: "", trim: true, maxlength: 300 },
    conversation: { type: String, default: "", trim: true, maxlength: 3000 },
    englishRating: { type: Number, min: 0, max: 5, default: 0 }, // ★ 1 – 5 (0 = not tested)
    language: { type: String, enum: ["", "English", "Hindi", "Both"], default: "" }, // course asked about
    mode: { type: String, enum: ["", "online", "offline"], default: "" },
    notes: { type: [noteSchema], default: [] }, // later calls ("called again, joins Monday")

    managerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    managerName: { type: String, default: "" },
    date: { type: String, required: true }, // "DD-MM-YYYY" (India) — the day they talked
    month: { type: String, required: true }, // "YYYY-MM"

    // linked when the person creates an account with this phone
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    joinedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

admissionSchema.index({ month: 1, managerId: 1 });
admissionSchema.index({ userId: 1 });

module.exports = mongoose.models.Admission || mongoose.model("Admission", admissionSchema);
