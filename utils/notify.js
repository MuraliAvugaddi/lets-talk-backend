// =====================================================
// 🔔 WHAT each notification says (one place → easy to change the words)
// All functions run in the background: they never slow down or break an API.
// =====================================================
const push = require("./push");

// 📥 also keep it on the student's Messages page (in the app) — background, never throws
const keep = (row) => push.later(() => require("../Controllers/UserContollers/stageMessageController").record(row));

const langStage = (language, stage) =>
  `${language === "Hindi" ? "Hindi" : "English"} ${String(stage || "").replace(/stage/i, "Stage ")}`.trim();

const notify = {
  // 📢 admin notice → online / offline / all students
  notice: (message, targetMode) => {
    keep({ kind: "notice", title: "📢 Notice", message, language: "All", mode: targetMode });
    return push.later(() =>
      push.toTopic(push.topicForTarget(targetMode), {
        title: "📢 Let's Speak notice",
        body: message,
        data: { click: "home", type: "notice" },
      })
    );
  },

  // 🎙 special class set for today
  specialClassSet: (title, startTime) => {
    const t = `🎙 ${title || "Surendra Sir Special Class"}`;
    const body = `Today at ${startTime}. Tap Join on your class as usual — today it takes you to Sir's class. Attendance is counted.`;
    keep({ kind: "special", title: t, message: body, language: "All" });
    return push.later(() =>
      push.toTopic("students", { title: t, body, data: { click: "assembly", type: "assembly" } })
    );
  },

  // 🔴 Sir is LIVE now (sent once, when the host opens the special class)
  specialClassLive: (title) =>
    push.later(() =>
      push.toTopic("students", {
        title: `🔴 ${title || "Surendra Sir Special Class"} is LIVE now`,
        body: "Open the app and tap Join — today every class goes to Sir's class. Attendance is counted.",
        data: { click: "assembly", type: "assembly" },
      })
    ),

  // ⏰ special class starts in 10 minutes
  specialClassSoon: (title, startTime) =>
    push.later(() =>
      push.toTopic("students", {
        title: `⏰ ${title || "Special class"} starts in 10 minutes`,
        body: `Starts at ${startTime}. Open the app and join.`,
        data: { click: "assembly", type: "assembly" },
      })
    ),

  // 🌧 offline classes are online today
  //    stages = ["stage1","stage3"] → only those stages (empty = all)
  rainDay: (reason, stages = []) => {
    const title = stages && stages.length
      ? `🌧 ${stages.map((s) => s.replace("stage", "Stage ")).join(", ")}: class is ONLINE today`
      : "🌧 Today's class is ONLINE";
    const body = `${reason ? `${reason}. ` : ""}${
      stages && stages.length
        ? "Offline students of these stages: join from the app at your usual time. Other stages come to the institute as usual."
        : "Offline students: join your class from the app today at your usual time."
    }`;
    keep({ kind: "rain", title, message: body, language: "All", stages, mode: "offline" });
    return push.later(() => push.toTopic("mode_offline", { title, body, data: { click: "home", type: "rain" } }));
  },

  // ✅ ⏰ ❌ attendance
  attendance: (userId, status, { language, stage, lateByMinutes } = {}) => {
    const what = langStage(language, stage);
    const text = {
      Present: { title: "✅ Attendance: Present", body: `You are marked present for ${what} today. Keep it up!` },
      Late: {
        title: "⏰ Attendance: Late",
        body: `You were ${lateByMinutes ? `${lateByMinutes} min ` : ""}late for ${what} today. Please come on time.`,
      },
      Absent: { title: "❌ Attendance: Absent", body: `You were absent for ${what} today. Don't miss tomorrow's class!` },
    }[status];
    if (!text) return;
    push.later(() => push.toUsers(userId, { ...text, data: { click: "attendance", type: "attendance" } }));
  },

  // 🎉 new stage unlocked
  stageUnlocked: (userId, language, stageNumbers) => {
    if (!stageNumbers.length) return;
    const list = stageNumbers.map((n) => `Stage ${n}`).join(", ");
    keep({ kind: "stage", title: "🎉 Congratulations!", message: `You are promoted — ${language} ${list} is now open for you.`, student: userId });
    push.later(() =>
      push.toUsers(userId, {
        title: "🎉 Congratulations!",
        body: `You are promoted — ${language} ${list} is now open for you.`,
        data: { click: "home", type: "stage" },
      })
    );
  },

  // 🎓 last stage finished
  courseFinished: (userId, language) =>
    push.later(() =>
      push.toUsers(userId, {
        title: "🎓 Course completed!",
        body: `Congratulations! You finished the ${language === "Hindi" ? "Hindi" : "English"} course. All your study material stays open in the app.`,
        data: { click: "home", type: "stage" },
      })
    ),

  // 🔄 admin changed online / offline
  //    extra = "Only till 8 Nov. After that you are offline again." (temporary change)
  modeChanged: (user, extra = "") =>
    push.later(async () => {
      await push.syncTopics(user);
      await push.toUsers(user._id, {
        title: user.mode === "online" ? "🔄 You are now an ONLINE student" : "🔄 You are now an OFFLINE student",
        body:
          (user.mode === "online"
            ? "Join your classes from the app (live audio class)."
            : "Come to the institute and check in with 'I Am Here'.") + (extra ? ` ${extra}` : ""),
        data: { click: "home", type: "mode" },
      });
    }),

  // 📝 new test is live for one language + stage → only those students
  testReleased: (language, stage) => {
    keep({ kind: "test", title: "📝 New test is live!", message: `${langStage(language, stage)} test is open now. Please complete it on time.`, language, stages: [stage] });
    return push.later(async () => {
      const User = require("../Models/users");
      const key = language === "Hindi" ? "hindiAccess" : "englishAccess";
      const ids = await User.find({ role: "student", [`${key}.${stage}`]: true }).distinct("_id");
      if (!ids.length) return;
      await push.toUsers(ids, {
        title: "📝 New test is live!",
        body: `${langStage(language, stage)} test is open now. Please complete it on time.`,
        data: { click: "tests", type: "test" },
      });
    });
  },

  // 📚 new / updated study material → that stage's students (Messages page + push)
  //    current stage AND finished stages (material only) get it
  materialAdded: (language, stage, { month = 0, day = 0, title = "", updated = false } = {}) => {
    const what = `${langStage(language, stage)}${month ? ` • Month ${month}` : ""}${day ? ` • Day ${day}` : ""}`;
    const head = updated ? "📚 Study material updated" : "📚 New study material";
    const body = `${what}${title ? ` — ${title}` : ""} is ready. Open Study Material in the app.`;
    keep({ kind: "material", title: head, message: body, language, stages: [stage] });
    return push.later(async () => {
      const User = require("../Models/users");
      const a = language === "Hindi" ? "hindiAccess" : "englishAccess";
      const d = language === "Hindi" ? "hindiDone" : "englishDone";
      const ids = await User.find({ role: "student", $or: [{ [`${a}.${stage}`]: true }, { [`${d}.${stage}`]: true }] }).distinct("_id");
      if (!ids.length) return;
      await push.toUsers(ids, { title: head, body, data: { click: "messages", type: "material" } });
    });
  },

  // 💳 fee
  feeApproved: (userId) => {
    keep({ kind: "fee", title: "✅ Fee received", message: "Thank you! Your fee for this month is confirmed.", student: userId });
    return push.later(() =>
      push.toUsers(userId, {
        title: "✅ Fee received",
        body: "Thank you! Your fee for this month is confirmed.",
        data: { click: "fees", type: "fee" },
      })
    );
  },
  // 💰 part of the fee received → how much is left
  feePartial: (userId, amount, balance, total) => {
    keep({
      kind: "fee",
      title: `💰 ₹${amount} received`,
      message: `Thank you! ₹${balance} is still left of your ₹${total} fee this month. Please pay it and upload the screenshot in the app.`,
      student: userId,
    });
    return push.later(() =>
      push.toUsers(userId, {
        title: `💰 ₹${amount} received`,
        body: `Thank you! ₹${balance} is still left of your ₹${total} fee this month. Please pay it and upload the screenshot in the app.`,
        data: { click: "fees", type: "fee" },
      })
    );
  },
  // 🗑 the manager removed a screenshot that was approved by mistake → upload again
  feeRemoved: (userId, reason = "") => {
    const body = reason
      ? `${reason} — your payment screenshot was removed. Please upload it again in the app.`
      : "Your payment screenshot was removed by the manager. Please upload it again in the app.";
    keep({ kind: "fee", title: "⚠️ Payment screenshot removed", message: body, student: userId });
    return push.later(() =>
      push.toUsers(userId, {
        title: "⚠️ Payment screenshot removed",
        body,
        data: { click: "fees", type: "fee" },
      })
    );
  },
  feeRejected: (userId, reason = "") => {
    const body = reason
      ? `${reason} — please upload the correct payment screenshot again in the app.`
      : "Please check and upload your payment screenshot again.";
    keep({ kind: "fee", title: "⚠️ Fee screenshot not accepted", message: body, student: userId });
    return push.later(() =>
      push.toUsers(userId, {
        title: "⚠️ Fee screenshot not accepted",
        body,
        data: { click: "fees", type: "fee" },
      })
    );
  },
  // ✉️ manager writes to one or many students from the fee screen
  // ("please upload your fee screenshot", "screenshot not clear, upload again" …)
  feeMessage: (userIds, text) => {
    const ids = (Array.isArray(userIds) ? userIds : [userIds]).filter(Boolean);
    for (const id of ids) keep({ kind: "fee", title: "💳 Message about your fee", message: text, student: id });
    return push.later(() =>
      push.toUsers(ids, { title: "💳 Message about your fee", body: text, data: { click: "fees", type: "fee" } })
    );
  },
  feeReminder: () => {
    keep({ kind: "fee", title: "💳 Monthly fee reminder", message: "A new month has started. Please pay your fee and upload the screenshot in the app.", language: "All" });
    return push.later(() =>
      push.toTopic("students", {
        title: "💳 Monthly fee reminder",
        body: "A new month has started. Please pay your fee and upload the screenshot in the app.",
        data: { click: "fees", type: "fee" },
      })
    );
  },

  // 🗣 trainer / admin gave this student access to a club
  clubAccess: (userId, language, stage, byName) => {
    const what = `${language === "Hindi" ? "Hindi" : "English"} Club ${String(stage || "").replace(/stage/i, "Stage ")}`;
    const title = `🗣 You can join the ${what}`;
    const body = `${byName ? `${byName} gave you` : "You got"} access to the ${what}. Practise speaking there and improve faster — open the app and join when the club is live.`;
    keep({ kind: "club", title, message: body, student: userId });
    push.later(() => push.toUsers(userId, { title, body, data: { click: "home", type: "club" } }));
  },
};

module.exports = notify;
