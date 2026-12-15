// =====================================================
// 🎓 COURSE COMPLETED
//   GET  /api/admin/course-completed?language=English&q=
//        → students who finished the course (when, fees, attendance, other course)
//   POST /api/admin/course-complete  { userId, language }
//        → Student Control button: course completed now
//          (all 7 stages = study material, no live class / attendance / tests)
// A student also becomes "completed" automatically when promoted out of Stage 7.
// =====================================================
const mongoose = require("mongoose");
const User = require("../../Models/users");
const Attendance = require("../../Models/attendance");
const { normLanguage, isValidId, escapeRegex, normSection } = require("../../utils/normalize");
const sa = require("../../utils/stageAccess");
const notify = require("../../utils/notify");
const push = require("../../utils/push");
const { _internal: dropInternal } = require("./dropoutController");

const completedQuery = (language) => {
  const f = sa.fields(language);
  const cf = sa.completedField(language);
  return {
    role: "student",
    isDropout: { $ne: true },
    $or: [
      { [cf]: { $ne: null } },
      // finished the old way (before the date was saved): Stage 7 done, nothing current
      { [`${f.done}.stage7`]: true, $nor: sa.STAGES.map((s) => ({ [`${f.access}.${s}`]: true })) },
    ],
  };
};

// GET /admin/course-completed
const listCompleted = async (req, res) => {
  try {
    const language = normLanguage(req.query.language) || "English";
    const filter = completedQuery(language);
    const q = String(req.query.q || "").trim();
    if (q) filter.$and = [{ $or: [{ name: new RegExp(escapeRegex(q), "i") }, { phone: new RegExp(escapeRegex(q)) }] }];
    const cf = sa.completedField(language);
    const other = language === "Hindi" ? "English" : "Hindi";

    const [students, enCount, hiCount] = await Promise.all([
      User.find(filter)
        .select(
          `name phone mode onlineSection createdAt feeStatus lastFeePaymentDate ${cf} englishAccess hindiAccess englishDone hindiDone englishCompletedAt hindiCompletedAt`
        )
        .sort({ [cf]: -1, name: 1 })
        .limit(2000)
        .lean(),
      User.countDocuments(completedQuery("English")),
      User.countDocuments(completedQuery("Hindi")),
    ]);

    const ids = students.map((s) => s._id);
    const att = ids.length
      ? await Attendance.aggregate([
          { $match: { userId: { $in: ids }, language } },
          {
            $group: {
              _id: "$userId",
              total: { $sum: 1 },
              came: { $sum: { $cond: [{ $in: ["$status", ["Present", "Late", "Partial"]] }, 1, 0] } },
            },
          },
        ])
      : [];
    const attById = new Map(att.map((a) => [String(a._id), a]));
    const fo = sa.fields(other);

    const list = students.map((s) => {
      const a = attById.get(String(s._id)) || { total: 0, came: 0 };
      const days = s[cf] && s.createdAt ? Math.max(1, Math.round((new Date(s[cf]) - new Date(s.createdAt)) / 86400000)) : null;
      return {
        id: String(s._id),
        name: s.name,
        phone: s.phone,
        mode: s.mode,
        section: normSection(s.onlineSection),
        joinedAt: s.createdAt,
        completedAt: s[cf] || null, // null = finished before dates were saved
        daysTaken: days,
        attendance: { total: a.total, came: a.came, percent: a.total ? Math.round((a.came / a.total) * 100) : 0 },
        feeStatus: s.feeStatus,
        monthsPending: dropInternal.monthsPending(s),
        otherCourse: {
          language: other,
          current: sa.STAGES.filter((x) => sa.plain(s[fo.access])[x]),
          completed: sa.isCompleted(s, other),
        },
      };
    });
    res.status(200).json({ language, summary: { English: enCount, Hindi: hiCount }, students: list });
  } catch (error) {
    console.error("Course completed list error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// POST /admin/course-complete
const markCompleted = async (req, res) => {
  try {
    const { userId } = req.body;
    const language = normLanguage(req.body.language);
    if (!isValidId(userId)) return res.status(400).json({ message: "Valid userId required" });
    if (!language) return res.status(400).json({ message: "Choose English or Hindi" });
    const user = await User.findById(new mongoose.Types.ObjectId(String(userId)));
    if (!user || user.role !== "student") return res.status(404).json({ message: "Student not found" });
    if (user.isDropout) return res.status(409).json({ message: "This student is a dropout — rejoin first" });
    if (sa.isCompleted(user, language)) return res.status(409).json({ message: `${user.name} already completed ${language}` });

    sa.completeCourse(user, language);
    await user.save();
    if (req.io) {
      req.io.to(String(user._id)).emit("permissions_updated", {
        englishAccess: user.englishAccess,
        hindiAccess: user.hindiAccess,
        englishDone: user.englishDone,
        hindiDone: user.hindiDone,
        englishCompletedAt: user.englishCompletedAt || null,
        hindiCompletedAt: user.hindiCompletedAt || null,
      });
      req.io.to("admin_room").emit("student_update", {
        userId: String(user._id),
        by: "admin",
        user: require("./authController").toPublicUser(user),
      });
    }
    notify.courseFinished(user._id, language);
    push.later(() => push.syncTopics(user)); // no class reminders for a finished course
    res.status(200).json({
      message: `${user.name} completed the ${language} course 🎓 All stages' study material stays open.`,
      completedAt: user[sa.completedField(language)],
    });
  } catch (error) {
    console.error("Mark course completed error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

module.exports = { listCompleted, markCompleted, _internal: { completedQuery } };
