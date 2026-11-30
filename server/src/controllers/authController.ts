import { Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'crypto';
import { User } from '../models/User.js';
import { ApiError } from '../utils/ApiError.js';
import { AuthRequest } from '../middleware/auth.js';
import {
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} from '../services/token.js';
import { getRedis, cacheKey } from '../config/redis.js';
import { config } from '../config/index.js';
import { recordAudit } from '../services/audit.js';
import { AuditAction } from '../models/AuditLog.js';

/** Parses jsonwebtoken-style durations ("7d", "15m", "3600") into milliseconds. */
function durationMs(value: string, fallbackMs: number): number {
  const match = /^(\d+)\s*(ms|s|m|h|d|w)?$/i.exec(value.trim());
  if (!match) return fallbackMs;
  const n = Number(match[1]);
  const unit = (match[2] ?? 's').toLowerCase();
  const mult: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };
  return n * mult[unit];
}

// Kept in sync with REFRESH_TOKEN_TTL so the cookie and the JWT expire together.
const REFRESH_TOKEN_AGE_MS = durationMs(config.refreshTokenTtl, 7 * 24 * 60 * 60 * 1000);
const REFRESH_TOKEN_AGE_S = Math.ceil(REFRESH_TOKEN_AGE_MS / 1000);

const cookieOptions = {
  httpOnly: true,
  secure: config.cookieSecure,
  sameSite: (config.cookieSecure ? 'none' : 'lax') as 'none' | 'lax',
  path: '/api/auth',
};

// Hash of a random value: login spends the same bcrypt time whether or not the email exists,
// so response timing doesn't reveal which emails are registered.
const DUMMY_HASH = bcrypt.hashSync(randomUUID(), 10);

function setTokens(res: Response, userId: string): { accessToken: string; refreshToken: string } {
  const accessToken = signAccessToken(userId, randomUUID());
  const refreshToken = signRefreshToken(userId, randomUUID());

  res.cookie('refreshToken', refreshToken, { ...cookieOptions, maxAge: REFRESH_TOKEN_AGE_MS });

  return { accessToken, refreshToken };
}

function revokeKey(jti: string) {
  return cacheKey('token', 'blacklist', jti);
}

function publicUser(user: {
  _id: unknown;
  name: string;
  email: string;
  avatar?: string;
  title?: string;
  bio?: string;
  role?: string;
  status?: string;
}) {
  return {
    id: String(user._id),
    name: user.name,
    email: user.email,
    avatar: user.avatar ?? '',
    title: user.title ?? '',
    bio: user.bio ?? '',
    role: user.role ?? 'user',
    status: user.status ?? 'active',
  };
}

export async function register(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { name, email, password } = req.body;

    if (!name || !email || !password) {
      throw ApiError.badRequest('name, email and password are required');
    }
    if (typeof name !== 'string' || !name.trim() || typeof email !== 'string') {
      throw ApiError.badRequest('Invalid name or email');
    }
    if (typeof password !== 'string' || password.length < 8) {
      throw ApiError.badRequest('Password must be at least 8 characters');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw ApiError.badRequest('Invalid email address');
    }

    const existing = await User.findOne({ email: String(email).toLowerCase() });
    if (existing) throw ApiError.conflict('Email is already registered');

    const hash = await bcrypt.hash(password, 10);
    const user = await User.create({ name: name.trim().slice(0, 80), email, password: hash });
    const { accessToken, refreshToken } = setTokens(res, String(user._id));
    await recordAudit(String(user._id), AuditAction.USER_REGISTERED, 'user', String(user._id), 'Registered account');

    res.status(201).json({
      success: true,
      data: { user: publicUser(user), accessToken },
    });
  } catch (err) {
    next(err);
  }
}

export async function login(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { email, password } = req.body;
    if (!email || !password || typeof password !== 'string') throw ApiError.badRequest('email and password are required');

    const user = await User.findOne({ email: String(email).toLowerCase().trim() }).select('+password');
    const match = await bcrypt.compare(password, user?.password ?? DUMMY_HASH);
    if (!user || !match) throw ApiError.unauthorized('Invalid email or password');

    if (user.status === 'suspended') throw ApiError.forbidden('Your account has been suspended');

    await User.findByIdAndUpdate(user._id, { lastSeen: new Date() });
    const { accessToken, refreshToken } = setTokens(res, String(user._id));
    await recordAudit(String(user._id), AuditAction.LOGIN, 'user', String(user._id), 'Logged in');

    res.json({
      success: true,
      data: { user: publicUser(user), accessToken },
    });
  } catch (err) {
    next(err);
  }
}

export async function refresh(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const token = req.cookies?.refreshToken;
    if (!token) throw ApiError.unauthorized('No refresh token');

    let payload;
    try {
      payload = verifyRefreshToken(token);
    } catch {
      throw ApiError.unauthorized('Invalid refresh token');
    }

    // Rotation: each refresh token is single-use. SET NX claims the jti atomically, so two
    // concurrent requests with the same token can't both succeed. If Redis is unreachable we
    // fail closed - otherwise logged-out (revoked) tokens would keep working during an outage.
    let claimed: string | null;
    try {
      claimed = await getRedis().set(revokeKey(payload.jti), '1', 'EX', REFRESH_TOKEN_AGE_S, 'NX');
    } catch {
      throw new ApiError(503, 'Session service temporarily unavailable, please try again', 'UNAVAILABLE');
    }
    if (claimed !== 'OK') throw ApiError.unauthorized('Refresh token has been revoked');

    const user = await User.findById(payload.sub);
    if (!user) throw ApiError.unauthorized('User no longer exists');
    if (user.status === 'suspended') {
      res.clearCookie('refreshToken', cookieOptions);
      throw ApiError.forbidden('Your account has been suspended');
    }

    const { accessToken, refreshToken } = setTokens(res, String(user._id));

    res.json({
      success: true,
      data: { user: publicUser(user), accessToken },
    });
  } catch (err) {
    next(err);
  }
}

export async function logout(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const token = req.cookies?.refreshToken;
    if (token) {
      try {
        const payload = verifyRefreshToken(token);
        await getRedis()
          .set(revokeKey(payload.jti), '1', 'EX', REFRESH_TOKEN_AGE_S)
          .catch(() => undefined);
        await recordAudit(payload.sub, AuditAction.LOGOUT, 'user', payload.sub, 'Logged out');
      } catch {
        // ignore invalid token on logout
      }
    }
    // Must match the options used to set the cookie, or cross-site browsers won't clear it.
    res.clearCookie('refreshToken', cookieOptions);
    res.json({ success: true, data: { message: 'Logged out' } });
  } catch (err) {
    next(err);
  }
}

export async function me(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const user = await User.findById(req.user!._id);
    if (!user) throw ApiError.unauthorized();
    res.json({ success: true, data: { user: publicUser(user) } });
  } catch (err) {
    next(err);
  }
}

export async function updateProfile(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const user = await User.findById(req.user!._id);
    if (!user) throw ApiError.notFound('User not found');

    const { name, title, bio, avatar } = req.body;
    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim()) throw ApiError.badRequest('Name cannot be empty');
      user.name = name.trim().slice(0, 80);
    }
    if (title !== undefined) user.title = String(title).slice(0, 80);
    if (bio !== undefined) user.bio = String(bio).slice(0, 500);
    if (avatar !== undefined) {
      if (typeof avatar !== 'string') throw ApiError.badRequest('Invalid avatar');
      user.avatar = avatar;
    }
    await user.save();
    await recordAudit(String(req.user!._id), AuditAction.USER_UPDATED, 'user', String(user._id), 'Updated profile');

    res.json({ success: true, data: { user: publicUser(user) } });
  } catch (err) {
    next(err);
  }
}