const express = require("express");
const router = express.Router();
const c = require("../../Controllers/UserContollers/chatController");
const { requireAuth } = require("../../middleware/authMiddleware");

// 💬 stage chat: student ↔ trainer ↔ manager
router.get("/mine", requireAuth("student"), c.mine);
router.get("/trainer", requireAuth("teacher"), c.trainerList);
router.get("/manager", requireAuth("manager", "admin"), c.managerList);
router.get("/unread", requireAuth(), c.unreadCount);
// ✉️ trainer / manager writes first (e.g. "why didn't you join today?")
router.get("/people", requireAuth("teacher", "manager", "admin"), c.people);
router.post("/start", requireAuth("teacher", "manager", "admin"), c.start);
router.get("/:id", requireAuth(), c.getChat);
router.post("/:id/messages", requireAuth(), c.send);
router.post("/:id/escalate", requireAuth("teacher", "manager", "admin"), c.escalate);
router.post("/:id/solve", requireAuth("manager", "admin"), c.solve);

module.exports = router;
