import { Types } from 'mongoose';
import { Board } from '../models/Board.js';
import { ApiError } from '../utils/ApiError.js';
import { getPlan, PLANS, Plan } from './plans.js';

type WithSubscription = { _id: Types.ObjectId | unknown; subscription?: { plan?: string | null } | null; members: unknown[] };

export function planFor(ws: WithSubscription): Plan {
  return getPlan(ws.subscription?.plan ?? 'free') ?? PLANS[0];
}

/** Throws 403 when adding `extra` members would exceed the workspace plan. -1 means unlimited. */
export function assertMemberCapacity(ws: WithSubscription, extra = 1): void {
  const plan = planFor(ws);
  const limit = plan.limits.members;
  if (limit >= 0 && ws.members.length + extra > limit) {
    throw ApiError.forbidden(`The ${plan.name} plan allows up to ${limit} members. Upgrade the workspace plan to add more.`);
  }
}

export async function assertBoardCapacity(ws: WithSubscription): Promise<void> {
  const plan = planFor(ws);
  const limit = plan.limits.boards;
  if (limit < 0) return;
  const count = await Board.countDocuments({ workspace: ws._id, archived: false });
  if (count >= limit) {
    throw ApiError.forbidden(`The ${plan.name} plan allows up to ${limit} active boards. Upgrade the workspace plan to add more.`);
  }
}
