// 👥 One phone number can have up to FOUR accounts — one of each kind:
//    • student  (student app)
//    • teacher  (trainer app)
//    • manager  (admin panel)
//    • admin    (admin panel)
// e.g. the owner (admin) can also have a trainer and a student account on his own
// number to check every app. Never two accounts of the SAME kind on one number.
//
// The apps tell the server which one they want with  "app": "student" | "trainer" | "manager".
// Old app versions don't send it → we still pick the right account (see pickLogin).
const STAFF = ["teacher", "manager", "mentor", "admin", "accountant", "quality"]; // staff SIDE (login) — office accounts + mentor too

const sideOfRole = (role) => (STAFF.includes(role) ? "staff" : "student");

/** "student" | "staff" | "" (unknown — old app) */
const appSide = (req) => {
  const a = String((req.body && req.body.app) || req.get?.("x-app") || "").toLowerCase().trim();
  if (a === "student") return "student";
  if (["trainer", "teacher", "manager", "mentor", "admin", "staff", "accountant", "quality"].includes(a)) return "staff";
  return "";
};

/** which account an app wants first when one number has several staff accounts */
const appPrefers = (req) => {
  const a = String((req.body && req.body.app) || req.get?.("x-app") || "").toLowerCase().trim();
  if (a === "trainer" || a === "teacher") return ["teacher", "manager", "admin"]; // trainer app
  if (a === "manager" || a === "admin") return ["admin", "manager", "mentor", "accountant", "quality", "teacher"]; // admin panel
  return ["teacher", "manager", "admin"]; // old apps / staff
};

/** Mongo filter: "this number already has THIS kind of account" */
const sameKindFilter = (role) => (STAFF.includes(role) ? { role } : sideFilter("student"));

/** Mongo filter for one side ({} = both sides) */
const sideFilter = (side) => {
  if (side === "staff") return { role: { $in: STAFF } };
  if (side === "student") return { role: { $nin: STAFF } }; // also old accounts without a role
  return {};
};

module.exports = { STAFF, sideOfRole, appSide, sideFilter, appPrefers, sameKindFilter };
