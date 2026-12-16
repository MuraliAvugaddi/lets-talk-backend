const express = require("express");
const router = express.Router();
const { listMessages, sendMessage, deleteMessage } = require("../../Controllers/UserContollers/stageMessageController");
const { requireAuth } = require("../../middleware/authMiddleware");

// ✅ admin, manager AND the quality-check dashboard
const ADMIN = ["manager", "admin", "quality"];

// students (their own messages) + admin (all)
router.get("/", requireAuth(), listMessages);

// admin / manager
router.post("/", requireAuth(...ADMIN), sendMessage);
router.delete("/:id", requireAuth(...ADMIN), deleteMessage);

module.exports = router;
