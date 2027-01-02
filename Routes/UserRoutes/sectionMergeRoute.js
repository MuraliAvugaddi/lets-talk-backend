const express = require("express");
const router = express.Router();
const {
  getActiveMerges,
  mergeSections,
  cancelMerge,
  resolveEffectiveSection,
} = require("../../Controllers/UserContollers/sectionMergeController");
const hindi = require("../../Controllers/UserContollers/hindiStageMergeController");
const english = require("../../Controllers/UserContollers/englishStageMergeController");
const clubMerge = require("../../Controllers/UserContollers/clubMergeController"); // 🗣 club merge
const { auth, requireAuth } = require("../../middleware/authMiddleware");

const ADMIN = ["manager", "admin"];
const STAFF = ["teacher", "manager", "admin"];

router.get("/section-merges", requireAuth(...STAFF), getActiveMerges);
router.post("/merge-sections", requireAuth(...ADMIN), mergeSections);
// admin — or that class's trainer ("I'm back") — checked inside
router.delete("/section-merges/:id", requireAuth(...STAFF), cancelMerge);
router.get("/resolve-section", auth(), resolveEffectiveSection);

// 🗣 CLUB MERGE (club trainer absent → that club joins another club today)
router.get("/club-merges", requireAuth(...STAFF), clubMerge.list);
router.post("/club-merges", requireAuth(...ADMIN), clubMerge.create);
router.delete("/club-merges", requireAuth(...ADMIN), clubMerge.cancelAll);
// admin — or that club's own trainer ("I'm back") — checked inside
router.delete("/club-merges/:id", requireAuth(...STAFF), clubMerge.cancel);

// 🔀 HINDI STAGE MERGE (Hindi has no sections → stages are merged: Stage 2 → Stage 1)
router.get("/hindi-stage-merges", requireAuth(...STAFF), hindi.getHindiMerges);
router.post("/merge-hindi-stages", requireAuth(...ADMIN), hindi.mergeHindiStages);
router.delete("/hindi-stage-merges", requireAuth(...ADMIN), hindi.cancelAllHindiMerges);
// admin — or that class's Hindi trainer ("I'm back") — checked inside
router.delete("/hindi-stage-merges/:id", requireAuth(...STAFF), hindi.cancelHindiMerge);

// 🔀 ENGLISH STAGE MERGE (online per stream, or offline classroom): Stage 2 → Stage 1
router.get("/english-stage-merges", requireAuth(...STAFF), english.getEnglishMerges);
router.post("/merge-english-stages", requireAuth(...ADMIN), english.mergeEnglishStages);
router.delete("/english-stage-merges", requireAuth(...ADMIN), english.cancelAllEnglishMerges);
// admin — or that class's English trainer ("I'm back") — checked inside
router.delete("/english-stage-merges/:id", requireAuth(...STAFF), english.cancelEnglishMerge);

module.exports = router;
