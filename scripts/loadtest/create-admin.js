// =====================================================================
// 👑 Create (or reset) an ADMIN account — use on a fresh / empty database
//
//   docker compose exec api node scripts/create-admin.js "Admin Name" 9876543210 "StrongPassword"
//
// • Same phone already admin → only the password and name are updated
// • Log in to the admin app with this phone + password, then create
//   managers / trainers from the app as usual
// =====================================================================
require("dotenv").config();
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const User = require("../Models/users");

(async () => {
  const [name, rawPhone, password] = process.argv.slice(2);
  const phone = String(rawPhone || "").replace(/\D/g, "").slice(-10);
  if (!name || phone.length !== 10 || !password || String(password).length < 6) {
    console.log('Usage: node scripts/create-admin.js "Admin Name" 9876543210 "Password(6+ chars)"');
    process.exit(1);
  }
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI is missing");
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 15000 });

  const hash = await bcrypt.hash(String(password), 10);
  const found = await User.findOne({ phone, role: "admin" });
  if (found) {
    found.name = String(name).trim();
    found.password = hash;
    await found.save();
    console.log(`✅ Admin updated: ${found.name} (${phone}) — new password set`);
  } else {
    await User.create({
      name: String(name).trim(),
      phone,
      password: hash,
      mode: "offline",
      role: "admin",
      onlineSection: "None",
      teacherSection: "None",
    });
    console.log(`✅ Admin created: ${String(name).trim()} (${phone})`);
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
