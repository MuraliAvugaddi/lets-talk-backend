const express = require("express");
const router = express.Router();
const c = require("../../Controllers/UserContollers/clubController");
const { requireAuth } = require("../../middleware/authMiddleware");

// 🗣 Clubs (English / Hindi Club Stage 1–5) — only students given access see them
router.get("/mine", requireAuth("student"), c.myClubs);
router.get("/access", requireAuth("teacher", "manager", "admin"), c.listAccess);
router.post("/access", requireAuth("teacher", "manager", "admin"), c.grantAccess);
router.delete("/access/:userId", requireAuth("teacher", "manager", "admin"), c.removeAccess);
router.get("/history", requireAuth("teacher", "manager", "admin"), c.history); // given / moved / removed + why
router.get("/trainer", requireAuth("teacher"), c.trainerClub);
router.get("/overview", requireAuth("manager", "admin"), c.overview);
router.get("/attendance", requireAuth("teacher", "manager", "admin"), c.attendance);

module.exports = router;
