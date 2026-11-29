// =====================================================================
// 👑 Create (or reset) an ADMIN or MANAGER account
//
//   Server:  docker compose exec api node scripts/create-admin.js "Admin Name" 9876543210 "StrongPassword"
//   Laptop:  node scripts/create-admin.js "Manager Name" 9876543210 "StrongPassword" manager
//
//   4th word = role: admin (default) or manager
// • Same phone already has that role → only the password and name are updated
// • Log in to the admin app with this phone + password, then create
//   managers / trainers from the app as usual
// =====================================================================
require("dotenv").config();
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const User = require("../Models/users");

(async () => {
  const [name, rawPhone, password, rawRole] = process.argv.slice(2);
  const phone = String(rawPhone || "").replace(/\D/g, "").slice(-10);
  const role = String(rawRole || "admin").trim().toLowerCase();
  if (!name || phone.length !== 10 || !password || String(password).length < 6 || !["admin", "manager"].includes(role)) {
    console.log('Usage: node scripts/create-admin.js "Name" 9876543210 "Password(6+ chars)" [admin|manager]');
    process.exit(1);
  }
  const Label = role === "manager" ? "Manager" : "Admin";
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI is missing");
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 15000 });

  const hash = await bcrypt.hash(String(password), 10);
  const found = await User.findOne({ phone, role });
  if (found) {
    found.name = String(name).trim();
    found.password = hash;
    await found.save();
    console.log(`✅ ${Label} updated: ${found.name} (${phone}) — new password set`);
  } else {
    await User.create({
      name: String(name).trim(),
      phone,
      password: hash,
      mode: "offline",
      role,
      onlineSection: "None",
      teacherSection: "None",
    });
    console.log(`✅ ${Label} created: ${String(name).trim()} (${phone})`);
  }
  console.log("   Log in to the admin app with this phone number and password.");
  await mongoose.disconnect();
})().catch(async (e) => {
  console.error("❌", e.message);
  try {
    await mongoose.disconnect();
  } catch (_) {}
  process.exit(1);
});
