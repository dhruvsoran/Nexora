import rateLimit from 'express-rate-limit';
import { Request } from 'express';
import { AuthRequest } from './auth.js';

/** Rate limit keyed by the signed-in user (falls back to IP). Use after `protect`. */
export function userRateLimit(opts: { windowMs: number; limit: number; message: string }) {
  return rateLimit({
    windowMs: opts.windowMs,
    limit: opts.limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req: Request) => {
      const id = (req as AuthRequest).user?._id;
      return id ? `user:${String(id)}` : `ip:${req.ip}`;
    },
    message: { success: false, message: opts.message },
  });
}
