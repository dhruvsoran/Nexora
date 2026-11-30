import { Router } from 'express';
import {
  summarizeBoard,
  summarizeTask,
  estimateStoryPoints,
  suggestLabels,
  generateTasks,
  prioritizeTasks,
  detectRisks,
  weeklyReport,
} from '../controllers/aiController.js';
import { protect } from '../middleware/auth.js';
import { userRateLimit } from '../middleware/userRateLimit.js';

const router = Router();

// Gemini calls cost money; limit them per user. Applied per route so it doesn't
// touch the other /api routers this one is mounted next to.
const aiLimiter = userRateLimit({ windowMs: 15 * 60 * 1000, limit: 40, message: 'AI request limit reached, try again in a few minutes' });

router.get('/boards/:boardId/ai/summary', protect, aiLimiter, summarizeBoard);
router.get('/boards/:boardId/tasks/:taskId/ai/summary', protect, aiLimiter, summarizeTask);
router.post('/boards/:boardId/ai/estimate', protect, aiLimiter, estimateStoryPoints);
router.post('/boards/:boardId/ai/labels', protect, aiLimiter, suggestLabels);
router.post('/boards/:boardId/ai/generate', protect, aiLimiter, generateTasks);
router.post('/boards/:boardId/ai/prioritize', protect, aiLimiter, prioritizeTasks);
router.post('/boards/:boardId/ai/risks', protect, aiLimiter, detectRisks);
router.get('/workspaces/:workspaceId/ai/report', protect, aiLimiter, weeklyReport);

export default router;