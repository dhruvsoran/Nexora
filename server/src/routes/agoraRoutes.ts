import { Router } from 'express';
import { createVoiceSession, stopVoiceSession, getVoiceSession } from '../controllers/agoraController.js';
import { protect } from '../middleware/auth.js';
import { userRateLimit } from '../middleware/userRateLimit.js';

const router = Router();

router.use(protect);

// Each session starts a paid Agora agent, so cap how often one user can start them.
const voiceLimiter = userRateLimit({ windowMs: 60 * 60 * 1000, limit: 20, message: 'Voice session limit reached, try again later' });

router.post('/agora/voice/session', voiceLimiter, createVoiceSession);
router.post('/agora/voice/session/:agentId/leave', stopVoiceSession);
router.get('/agora/voice/session/:agentId', getVoiceSession);

export default router;