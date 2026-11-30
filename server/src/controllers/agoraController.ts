import { Response, NextFunction } from 'express';
import { AuthRequest } from '../middleware/auth.js';
import { ApiError } from '../utils/ApiError.js';
import { startVoiceAgent, leaveVoiceAgent, getVoiceAgentStatus, buildRtcToken } from '../services/agora.js';
import { getRedis, cacheKey } from '../config/redis.js';

const OWNER_TTL_SECONDS = 2 * 60 * 60;
// Fallback when Redis is unavailable (single-instance deployments still work).
const localOwners = new Map<string, { userId: string; expires: number }>();

async function rememberOwner(agentId: string, userId: string) {
  localOwners.set(agentId, { userId, expires: Date.now() + OWNER_TTL_SECONDS * 1000 });
  await getRedis().set(cacheKey('agora', 'agent', agentId), userId, 'EX', OWNER_TTL_SECONDS).catch(() => undefined);
}

/** Only the user who started an agent may inspect or stop it. */
async function assertOwner(agentId: string, userId: string) {
  let owner = await getRedis().get(cacheKey('agora', 'agent', agentId)).catch(() => null);
  if (!owner) {
    const local = localOwners.get(agentId);
    if (local && local.expires > Date.now()) owner = local.userId;
  }
  if (owner !== userId) throw ApiError.notFound('Voice session not found');
}

function randomUid(): number {
  return Math.floor(Math.random() * (2 ** 31 - 2)) + 1;
}

export async function createVoiceSession(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = String(req.user!._id);
    const rawContext = (req.body as { context?: unknown })?.context;
    const context = typeof rawContext === 'string' ? rawContext.slice(0, 4000) : undefined;
    const channel = `nexora-ai-${userId}`;

    let userUid = randomUid();
    let agentUid = randomUid();
    while (agentUid === userUid) agentUid = randomUid();

    const session = await startVoiceAgent({ channel, agentUid, userUid, context });
    const userToken = buildRtcToken(channel, userUid);
    await rememberOwner(session.agentId, userId);

    res.json({
      success: true,
      data: {
        appId: session.appId,
        agentId: session.agentId,
        channel: session.channel,
        userUid: session.userUid,
        userToken,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function stopVoiceSession(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const { agentId } = req.params;
    if (!agentId || !/^[\w-]{1,128}$/.test(agentId)) throw ApiError.badRequest('agentId is required');
    await assertOwner(agentId, String(req.user!._id));
    await leaveVoiceAgent(agentId);
    localOwners.delete(agentId);
    res.json({ success: true, data: { status: 'IDLE' } });
  } catch (err) {
    next(err);
  }
}

export async function getVoiceSession(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const { agentId } = req.params;
    if (!agentId || !/^[\w-]{1,128}$/.test(agentId)) throw ApiError.badRequest('agentId is required');
    await assertOwner(agentId, String(req.user!._id));
    const data = await getVoiceAgentStatus(agentId);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}