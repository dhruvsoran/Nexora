import { Request, Response, NextFunction } from 'express';
import { AuthRequest } from '../middleware/auth.js';
import { ApiError } from '../utils/ApiError.js';
import { User } from '../models/User.js';
import { Workspace } from '../models/Workspace.js';
import { Board } from '../models/Board.js';
import { Task } from '../models/Task.js';
import { AuditLog, AuditAction } from '../models/AuditLog.js';
import { recordAudit } from '../services/audit.js';
import { getIO, userRoom } from '../services/socketService.js';

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function requireAdmin(req: AuthRequest) {
  const user = await User.findById(req.user!._id).select('role');
  if (!user?.role || user.role !== 'admin') {
    throw ApiError.forbidden('Admin access required');
  }
  return user;
}

export async function adminStats(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    await requireAdmin(req);
    const [users, workspaces, boards, tasks, comments] = await Promise.all([
      User.countDocuments(),
      Workspace.countDocuments(),
      Board.countDocuments(),
      Task.countDocuments(),
      Task.aggregate([{ $group: { _id: null, total: { $sum: 1 } } }]),
    ]);
    const [proSubs, activeToday] = await Promise.all([
      Workspace.countDocuments({ 'subscription.plan': { $in: ['pro', 'business'] } }),
      User.countDocuments({ lastSeen: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } }),
    ]);

    res.json({
      success: true,
      data: {
        users,
        workspaces,
        boards,
        tasks,
        comments: comments[0]?.total ?? 0,
        paidWorkspaces: proSubs,
        activeToday,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function auditLogs(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    await requireAdmin(req);
    const limit = Math.max(1, Math.min(Number(req.query.limit) || 100, 500));
    const skip = Math.max(0, Number(req.query.skip) || 0);

    const logs = await AuditLog.find()
      .populate('actor', 'name email avatar')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();
    const total = await AuditLog.countDocuments();

    res.json({ success: true, data: { logs, total } });
  } catch (err) {
    next(err);
  }
}

export async function listUsers(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    await requireAdmin(req);
    const { q } = req.query;
    // Escape user input: raw regexes allowed pattern injection and catastrophic backtracking.
    const term = q ? escapeRegex(String(q).slice(0, 100)) : '';
    const filter = term ? { $or: [{ name: { $regex: term, $options: 'i' } }, { email: { $regex: term, $options: 'i' } }] } : {};
    const users = await User.find(filter as never)
      .select('name email avatar title role lastSeen createdAt status')
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();
    res.json({ success: true, data: users });
  } catch (err) {
    next(err);
  }
}

export async function updateUserRole(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const admin = await requireAdmin(req);
    const { id } = req.params;
    const { role } = req.body;
    if (!['user', 'admin'].includes(role)) throw ApiError.badRequest('Invalid role');
    if (!/^[a-f0-9]{24}$/i.test(id)) throw ApiError.badRequest('Invalid user id');

    const target = await User.findById(id);
    if (!target) throw ApiError.notFound('User not found');
    if (String(target._id) === String(admin._id)) throw ApiError.badRequest('Cannot change your own role');

    target.role = role;
    await target.save();
    await recordAudit(String(admin._id), AuditAction.ROLE_CHANGED, 'user', String(target._id), `Changed role to ${role}`);

    res.json({ success: true, data: { user: { id: String(target._id), role: target.role } } });
  } catch (err) {
    next(err);
  }
}

export async function suspendUser(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const admin = await requireAdmin(req);
    const { id } = req.params;
    if (!/^[a-f0-9]{24}$/i.test(id)) throw ApiError.badRequest('Invalid user id');
    const target = await User.findById(id);
    if (!target) throw ApiError.notFound('User not found');
    if (String(target._id) === String(admin._id)) throw ApiError.badRequest('Cannot suspend yourself');

    // Body { suspended: false } reinstates the account; there was previously no way to undo a suspension.
    const suspend = req.body?.suspended !== false;
    target.status = suspend ? 'suspended' : 'active';
    await target.save();
    if (suspend) getIO()?.in(userRoom(String(target._id))).disconnectSockets(true);
    await recordAudit(
      String(admin._id),
      suspend ? AuditAction.USER_SUSPENDED : AuditAction.USER_UPDATED,
      'user',
      String(target._id),
      suspend ? 'Suspended account' : 'Reinstated account'
    );

    res.json({ success: true, data: { user: { id: String(target._id), status: target.status } } });
  } catch (err) {
    next(err);
  }
}

export async function listWorkspaces(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    await requireAdmin(req);
    const limit = Math.max(1, Math.min(Number(req.query.limit) || 50, 200));
    const workspaces = await Workspace.find()
      .select('name key owner members subscription createdAt')
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    res.json({
      success: true,
      data: workspaces.map((w) => ({
        id: String(w._id),
        name: w.name,
        key: w.key,
        owner: String(w.owner),
        memberCount: w.members.length,
        subscription: w.subscription,
        createdAt: w.createdAt,
      })),
    });
  } catch (err) {
    next(err);
  }
}