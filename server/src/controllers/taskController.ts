import { Response, NextFunction } from 'express';
import { Types } from 'mongoose';
import { Task, TaskPriority } from '../models/Task.js';
import { Board, ColumnDoc } from '../models/Board.js';
import { Workspace, MemberDoc } from '../models/Workspace.js';
import { Comment } from '../models/Comment.js';
import { Activity, ActivityType } from '../models/Activity.js';
import { Notification, NotificationType } from '../models/Notification.js';
import { Milestone } from '../models/Milestone.js';
import { User } from '../models/User.js';
import { ApiError } from '../utils/ApiError.js';
import { AuthRequest } from '../middleware/auth.js';
import { isMember } from '../services/membership.js';
import { getIO, boardRoom, userRoom } from '../services/socketService.js';
import { getRedis, cacheKey } from '../config/redis.js';
import { destroyFile } from '../services/cloudinary.js';
import {
  assertObjectId,
  isObjectId,
  sanitizeAttachment,
  sanitizeAttachments,
  sanitizeLabels,
  sanitizeSubtasks,
} from '../utils/validate.js';

type BoardLike = { _id: Types.ObjectId; columns: unknown };
type WorkspaceLike = { _id: Types.ObjectId; members: unknown };
type TaskDoc = InstanceType<typeof Task>;

const DONE_COLUMN_NAMES = /^(done|completed?|closed|finished|shipped)$/i;

function invalidateBoard(boardId: string) {
  return getRedis().del(cacheKey('board', boardId)).catch(() => undefined);
}

async function getBoardOrThrow(id: string) {
  assertObjectId(id, 'board id');
  const board = await Board.findById(id);
  if (!board) throw ApiError.notFound('Board not found');
  return board;
}

async function getTaskOrThrow(board: { _id: Types.ObjectId }, taskId: string) {
  assertObjectId(taskId, 'task id');
  const task = await Task.findOne({ _id: taskId, board: board._id });
  if (!task) throw ApiError.notFound('Task not found');
  return task;
}

async function ensureMember(workspaceId: string, userId: string) {
  const ws = await Workspace.findById(workspaceId);
  if (!ws) throw ApiError.notFound('Workspace not found');
  if (!isMember(ws.members as unknown as MemberDoc[], String(userId))) {
    throw ApiError.forbidden('You are not a member of this workspace');
  }
  return ws;
}

function sortedColumns(board: BoardLike): ColumnDoc[] {
  return (board.columns as ColumnDoc[]).slice().sort((a, b) => a.order - b.order);
}

/** The column that means "finished": one named Done/Completed/etc., otherwise the last column. */
export function doneColumnId(board: BoardLike): string | null {
  const cols = sortedColumns(board);
  const named = cols.find((c) => DONE_COLUMN_NAMES.test(c.name.trim()));
  const col = named ?? cols[cols.length - 1];
  return col?._id ? String(col._id) : null;
}

function assertColumn(board: BoardLike, columnId: unknown): Types.ObjectId {
  const id = assertObjectId(String(columnId ?? ''), 'column id');
  if (!sortedColumns(board).some((c) => String(c._id) === id)) {
    throw ApiError.badRequest('That column does not exist on this board');
  }
  return new Types.ObjectId(id);
}

/** completedAt follows the column: set when entering the done column, cleared when leaving it. */
function syncCompletion(task: TaskDoc, board: BoardLike, explicit?: unknown) {
  const done = typeof explicit === 'boolean' ? explicit : String(task.columnId) === doneColumnId(board);
  if (done && !task.completedAt) task.completedAt = new Date();
  if (!done && task.completedAt) task.completedAt = null;
}

function validateAssignees(ws: WorkspaceLike, input: unknown): Types.ObjectId[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw ApiError.badRequest('assignees must be an array');
  const members = ws.members as unknown as MemberDoc[];
  const ids = [...new Set(input.map((a) => String((a as { id?: unknown })?.id ?? (a as { _id?: unknown })?._id ?? a)))];
  for (const id of ids) {
    if (!isObjectId(id) || !isMember(members, id)) throw ApiError.badRequest('Assignees must be members of this workspace');
  }
  return ids.map((id) => new Types.ObjectId(id));
}

async function validateDependencies(board: BoardLike, taskId: Types.ObjectId, input: unknown): Promise<Types.ObjectId[]> {
  if (input === null) return [];
  if (!Array.isArray(input)) throw ApiError.badRequest('dependencies must be an array');
  // Accept plain ids or the {id, title, status} objects the board API returns.
  const ids = [...new Set(input.map((d) => String((d as { id?: unknown })?.id ?? (d as { _id?: unknown })?._id ?? d)))];
  for (const id of ids) {
    if (!isObjectId(id)) throw ApiError.badRequest('Invalid dependency id');
    if (id === String(taskId)) throw ApiError.badRequest('A task cannot depend on itself');
  }
  if (!ids.length) return [];
  const found = await Task.countDocuments({ _id: { $in: ids }, board: board._id });
  if (found !== ids.length) throw ApiError.badRequest('Dependencies must be tasks on this board');
  return ids.map((id) => new Types.ObjectId(id));
}

async function validateMilestone(board: BoardLike, input: unknown): Promise<Types.ObjectId | null> {
  if (input === null || input === '') return null;
  const raw = typeof input === 'object' ? (input as { _id?: unknown })._id : input;
  const id = assertObjectId(String(raw ?? ''), 'milestone id');
  const exists = await Milestone.exists({ _id: id, board: board._id });
  if (!exists) throw ApiError.badRequest('Milestone must belong to this board');
  return new Types.ObjectId(id);
}

function nonNegativeNumber(value: unknown, label: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw ApiError.badRequest(`${label} must be a non-negative number`);
  return n;
}

function parseDueDate(value: unknown): Date | null {
  if (value === null || value === '') return null;
  const d = new Date(String(value));
  if (Number.isNaN(d.getTime())) throw ApiError.badRequest('Invalid due date');
  return d;
}

async function pushActivity(task: { _id: Types.ObjectId; board: Types.ObjectId }, workspaceId: Types.ObjectId, user: string, type: ActivityType, message: string) {
  return Activity.create({ task: task._id, board: task.board, workspace: workspaceId, author: user, type, message });
}

async function createNotificationFor(actor: string, recipient: string, workspaceId: Types.ObjectId, type: NotificationType, title: string, body = '', link = '') {
  if (String(actor) === String(recipient)) return;
  const notif = await Notification.create({
    user: recipient,
    workspace: workspaceId,
    type,
    title,
    body,
    link,
    actor,
  });
  const io = getIO();
  if (io) io.to(userRoom(String(recipient))).emit('notification:new', notif);
}

async function destroyAll(files: Array<{ publicId?: string; url?: string }>) {
  await Promise.all(files.filter((f) => f.publicId).map((f) => destroyFile(f.publicId!, f.url).catch(() => undefined)));
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function createTask(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const { boardId } = req.params;
    const { title, description, columnId, priority, labels, storyPoints, dueDate, assignees } = req.body;

    if (!title || typeof title !== 'string' || !title.trim()) throw ApiError.badRequest('title is required');
    const board = await getBoardOrThrow(boardId);
    const ws = await ensureMember(String(board.workspace), String(req.user!._id));

    const cols = sortedColumns(board);
    if (!cols.length) throw ApiError.badRequest('Board has no columns');
    const colRef = columnId ? assertColumn(board, columnId) : cols[0]._id!;
    const assigneeIds = validateAssignees(ws, assignees);

    const maxOrder = await Task.find({ board: board._id, columnId: colRef })
      .sort({ order: -1 })
      .select('order')
      .limit(1)
      .lean();
    const order = maxOrder.length ? maxOrder[0].order + 1 : 0;

    const task = new Task({
      board: board._id,
      workspace: board.workspace,
      columnId: colRef,
      title: title.trim(),
      description: typeof description === 'string' ? description : '',
      order,
      priority: priority ?? TaskPriority.MEDIUM,
      labels: sanitizeLabels(labels),
      storyPoints: storyPoints === undefined ? 0 : nonNegativeNumber(storyPoints, 'storyPoints'),
      dueDate: dueDate === undefined ? null : parseDueDate(dueDate),
      assignees: assigneeIds,
      createdBy: req.user!._id,
    });
    syncCompletion(task, board);
    await task.save();

    await pushActivity(task, ws._id, String(req.user!._id), ActivityType.CREATED, `created this task`);
    await invalidateBoard(String(board._id));

    for (const a of assigneeIds) {
      await createNotificationFor(
        String(req.user!._id),
        String(a),
        ws._id,
        NotificationType.TASK_ASSIGNED,
        `You were assigned to "${task.title}"`,
        board.name,
        `/workspaces/${String(ws._id)}/boards/${String(board._id)}`
      );
    }

    const io = getIO();
    if (io) io.to(boardRoom(String(board._id))).emit('task:created', { taskId: String(task._id) });

    res.status(201).json({ success: true, data: { task } });
  } catch (err) {
    next(err);
  }
}

export async function getTasks(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const { boardId } = req.params;
    const board = await getBoardOrThrow(boardId);
    await ensureMember(String(board.workspace), String(req.user!._id));

    const tasks = await Task.find({ board: board._id })
      .sort({ order: 1 })
      .populate('assignees', 'name email avatar title')
      .populate('createdBy', 'name email avatar')
      .lean();

    res.json({
      success: true,
      data: tasks.map((t) => ({
        id: String(t._id),
        title: t.title,
        columnId: String(t.columnId),
        order: t.order,
        priority: t.priority,
        labels: t.labels,
        storyPoints: t.storyPoints,
        dueDate: t.dueDate,
        completedAt: t.completedAt,
        assignees: t.assignees,
      })),
    });
  } catch (err) {
    next(err);
  }
}

export async function getTask(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const { boardId, taskId } = req.params;
    const board = await getBoardOrThrow(boardId);
    await ensureMember(String(board.workspace), String(req.user!._id));
    assertObjectId(taskId, 'task id');

    const task = await Task.findOne({ _id: taskId, board: board._id })
      .populate('assignees', 'name email avatar title')
      .populate('createdBy', 'name email avatar')
      .lean();
    if (!task) throw ApiError.notFound('Task not found');

    const [comments, activities] = await Promise.all([
      Comment.find({ task: task._id })
        .populate('author', 'name email avatar')
        .sort({ createdAt: 1 })
        .lean(),
      Activity.find({ task: task._id })
        .populate('author', 'name email avatar')
        .sort({ createdAt: -1 })
        .limit(50)
        .lean(),
    ]);

    res.json({
      success: true,
      data: { task, comments, activities },
    });
  } catch (err) {
    next(err);
  }
}

export async function updateTask(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const { boardId, taskId } = req.params;
    const board = await getBoardOrThrow(boardId);
    const ws = await ensureMember(String(board.workspace), String(req.user!._id));
    const task = await getTaskOrThrow(board, taskId);
    const previousAssigneeIds = (task.assignees ?? []).map((a) => String(a));
    const previousColumn = String(task.columnId);
    const body = req.body as Record<string, unknown>;
    let removedFiles: Array<{ publicId?: string; url?: string }> = [];

    if (body.title !== undefined) {
      if (typeof body.title !== 'string' || !body.title.trim()) throw ApiError.badRequest('title cannot be empty');
      task.title = body.title.trim();
    }
    if (body.description !== undefined) task.description = String(body.description ?? '');
    if (body.priority !== undefined) task.priority = body.priority as TaskPriority;
    if (body.labels !== undefined) task.labels = sanitizeLabels(body.labels);
    if (body.storyPoints !== undefined) task.storyPoints = nonNegativeNumber(body.storyPoints, 'storyPoints');
    if (body.timeEstimate !== undefined) task.timeEstimate = nonNegativeNumber(body.timeEstimate, 'timeEstimate');
    if (body.timeSpent !== undefined) task.timeSpent = nonNegativeNumber(body.timeSpent, 'timeSpent');
    if (body.order !== undefined) task.order = nonNegativeNumber(body.order, 'order');
    if (body.dueDate !== undefined) task.dueDate = parseDueDate(body.dueDate);
    if (body.columnId !== undefined) task.columnId = assertColumn(board, body.columnId);
    if (body.assignees !== undefined) task.assignees = validateAssignees(ws, body.assignees);
    if (body.dependencies !== undefined) task.dependencies = await validateDependencies(board, task._id, body.dependencies);
    if (body.milestone !== undefined) task.milestone = await validateMilestone(board, body.milestone);
    if (body.subtasks !== undefined) task.set('subtasks', sanitizeSubtasks(body.subtasks));
    if (body.attachments !== undefined) {
      // Attachments are added through /attachments; here they can only be removed.
      const keep = new Set(sanitizeAttachments(body.attachments).map((a) => a.publicId));
      const current = task.attachments as unknown as Array<{ publicId: string; url: string }>;
      removedFiles = current.filter((a) => !keep.has(a.publicId));
      task.set('attachments', current.filter((a) => keep.has(a.publicId)));
    }
    syncCompletion(task, board);

    await task.save();
    await destroyAll(removedFiles);

    const moved = String(task.columnId) !== previousColumn;
    await pushActivity(
      task,
      ws._id,
      String(req.user!._id),
      moved ? ActivityType.MOVED : ActivityType.UPDATED,
      moved ? 'moved the task' : 'updated the task'
    );

    if (body.assignees !== undefined) {
      for (const id of task.assignees.map((a) => String(a))) {
        if (!previousAssigneeIds.includes(id)) {
          await createNotificationFor(
            String(req.user!._id),
            id,
            ws._id,
            NotificationType.TASK_ASSIGNED,
            `You were assigned to "${task.title}"`,
            board.name,
            `/workspaces/${String(ws._id)}/boards/${String(board._id)}`
          );
        }
      }
    }

    await invalidateBoard(String(board._id));

    const io = getIO();
    if (io) io.to(boardRoom(String(board._id))).emit('task:updated', { taskId: String(task._id) });

    res.json({ success: true, data: { task } });
  } catch (err) {
    next(err);
  }
}

export async function moveTask(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const { boardId, taskId } = req.params;
    const { columnId, targetOrder } = req.body;

    const board = await getBoardOrThrow(boardId);
    const ws = await ensureMember(String(board.workspace), String(req.user!._id));
    const task = await getTaskOrThrow(board, taskId);
    if (!columnId) throw ApiError.badRequest('columnId is required');

    const target = assertColumn(board, columnId);
    const sameColumn = String(task.columnId) === String(target);

    // Load the destination column WITHOUT the moved task, then insert it at the requested index.
    // (Previously the moved task was looked up by its new column before being saved, so it was
    // never found and splice(-1, 1) silently dropped the column's last task from the renumbering.)
    const peers = await Task.find({ board: board._id, columnId: target, _id: { $ne: task._id } }).sort({ order: 1 });
    const index =
      typeof targetOrder === 'number' && Number.isFinite(targetOrder)
        ? Math.max(0, Math.min(Math.floor(targetOrder), peers.length))
        : peers.length;

    task.columnId = target;
    peers.splice(index, 0, task);
    peers.forEach((p, i) => {
      if (p.order !== i) p.order = i;
    });
    syncCompletion(task, board, req.body.completed);

    await Promise.all(peers.filter((p) => p.isModified()).map((p) => p.save()));
    await pushActivity(task, ws._id, String(req.user!._id), ActivityType.MOVED, sameColumn ? 'reordered the task' : 'moved the task');

    await invalidateBoard(String(board._id));
    const io = getIO();
    if (io) io.to(boardRoom(String(board._id))).emit('task:moved', { taskId: String(task._id) });

    res.json({ success: true, data: { task } });
  } catch (err) {
    next(err);
  }
}

export async function deleteTask(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const { boardId, taskId } = req.params;
    const board = await getBoardOrThrow(boardId);
    await ensureMember(String(board.workspace), String(req.user!._id));
    const task = await getTaskOrThrow(board, taskId);

    const files = [
      ...((task.attachments ?? []) as unknown as Array<{ publicId: string; url: string }>),
      ...((task.voiceNotes ?? []) as unknown as Array<{ publicId: string; url: string }>),
    ];

    await Comment.deleteMany({ task: task._id });
    await Activity.deleteMany({ task: task._id });
    await Task.updateMany({ dependencies: task._id }, { $pull: { dependencies: task._id } });
    await task.deleteOne();
    await invalidateBoard(String(board._id));
    await destroyAll(files);

    const io = getIO();
    if (io) io.to(boardRoom(String(board._id))).emit('task:deleted', { taskId });

    res.json({ success: true, data: { deleted: true } });
  } catch (err) {
    next(err);
  }
}

export async function addComment(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const { boardId, taskId } = req.params;
    const { body } = req.body;
    if (typeof body !== 'string' || !body.trim()) throw ApiError.badRequest('Comment body is required');
    const attachments = sanitizeAttachments(req.body.attachments);

    const board = await getBoardOrThrow(boardId);
    const ws = await ensureMember(String(board.workspace), String(req.user!._id));
    const task = await getTaskOrThrow(board, taskId);

    const comment = await Comment.create({
      task: task._id,
      board: board._id,
      workspace: board.workspace,
      author: req.user!._id,
      body,
      attachments,
    });

    await pushActivity(task, ws._id, String(req.user!._id), ActivityType.COMMENTED, 'commented on this task');

    const populated = await Comment.findById(comment._id).populate('author', 'name email avatar');
    const me = String(req.user!._id);
    const link = `/workspaces/${String(ws._id)}/boards/${String(board._id)}`;
    const notified = new Set<string>([me]);

    // Mentions first: "@Name" must be followed by a non-name character, so "@Al" no longer pings "Alice".
    const memberIds = ws.members.map((m) => String(m.user));
    const workspaceUsers = await User.find({ _id: { $in: memberIds } }).select('name');
    for (const u of workspaceUsers) {
      const id = String(u._id);
      if (notified.has(id)) continue;
      const mention = new RegExp(`(^|\\s)@${escapeRegex(u.name)}(?![\\p{L}\\p{N}_])`, 'iu');
      if (mention.test(body)) {
        notified.add(id);
        await createNotificationFor(me, id, ws._id, NotificationType.TASK_MENTIONED, `${req.user!.name} mentioned you on "${task.title}"`, body.slice(0, 120), link);
      }
    }

    for (const assignee of task.assignees ?? []) {
      const id = String(assignee);
      if (notified.has(id)) continue;
      notified.add(id);
      await createNotificationFor(me, id, ws._id, NotificationType.COMMENT, `${req.user!.name} commented on "${task.title}"`, body.slice(0, 120), link);
    }

    const io = getIO();
    if (io) io.to(boardRoom(String(board._id))).emit('comment:created', { comment: populated });

    res.status(201).json({ success: true, data: { comment: populated } });
  } catch (err) {
    next(err);
  }
}

export async function deleteComment(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const { boardId, commentId } = req.params;
    const board = await getBoardOrThrow(boardId);
    await ensureMember(String(board.workspace), String(req.user!._id));
    assertObjectId(commentId, 'comment id');

    const comment = await Comment.findOne({ _id: commentId, board: board._id });
    if (!comment) throw ApiError.notFound('Comment not found');
    if (String(comment.author) !== String(req.user!._id)) {
      throw ApiError.forbidden('You can only delete your own comments');
    }
    await comment.deleteOne();
    await destroyAll(comment.attachments as unknown as Array<{ publicId: string; url: string }>);

    const io = getIO();
    if (io) io.to(boardRoom(String(board._id))).emit('comment:deleted', { commentId });
    res.json({ success: true, data: { deleted: true } });
  } catch (err) {
    next(err);
  }
}

export async function taskActivity(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const { boardId, taskId } = req.params;
    const board = await getBoardOrThrow(boardId);
    await ensureMember(String(board.workspace), String(req.user!._id));
    // Make sure the task actually belongs to this board before returning its history.
    const task = await getTaskOrThrow(board, taskId);

    const activities = await Activity.find({ task: task._id })
      .populate('author', 'name email avatar')
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    res.json({ success: true, data: activities });
  } catch (err) {
    next(err);
  }
}

export async function logTime(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const { boardId, taskId } = req.params;
    const minutes = Number(req.body.minutes);
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 24 * 60) {
      throw ApiError.badRequest('minutes must be between 1 and 1440');
    }

    const board = await getBoardOrThrow(boardId);
    const ws = await ensureMember(String(board.workspace), String(req.user!._id));
    const task = await getTaskOrThrow(board, taskId);

    task.timeSpent = (task.timeSpent ?? 0) + minutes;
    await task.save();
    await pushActivity(task, ws._id, String(req.user!._id), ActivityType.UPDATED, `logged ${minutes} min of time on this task`);
    await invalidateBoard(String(board._id));

    const io = getIO();
    if (io) io.to(boardRoom(String(board._id))).emit('task:updated', { taskId: String(task._id) });

    res.json({ success: true, data: { timeSpent: task.timeSpent } });
  } catch (err) {
    next(err);
  }
}

export async function attachFile(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const { boardId, taskId } = req.params;
    const attachment = sanitizeAttachment(req.body.attachment);

    const board = await getBoardOrThrow(boardId);
    const ws = await ensureMember(String(board.workspace), String(req.user!._id));
    const task = await getTaskOrThrow(board, taskId);

    task.attachments.push(attachment);
    await task.save();
    await pushActivity(task, ws._id, String(req.user!._id), ActivityType.UPDATED, 'attached a file to this task');
    await invalidateBoard(String(board._id));

    const io = getIO();
    if (io) io.to(boardRoom(String(board._id))).emit('task:updated', { taskId: String(task._id) });

    res.status(201).json({ success: true, data: { task } });
  } catch (err) {
    next(err);
  }
}

export async function addVoiceNote(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const { boardId, taskId } = req.params;
    const { durationMs, mime } = req.body;
    const attachment = sanitizeAttachment(req.body.attachment);
    const cleanMime = typeof mime === 'string' && /^audio\/[\w.+-]+$/i.test(mime) ? mime : 'audio/webm';

    const board = await getBoardOrThrow(boardId);
    const ws = await ensureMember(String(board.workspace), String(req.user!._id));
    const task = await getTaskOrThrow(board, taskId);

    const note = {
      publicId: attachment.publicId,
      url: attachment.url,
      name: attachment.name,
      durationMs: Math.max(0, Number(durationMs) || 0),
      mime: cleanMime,
      by: { _id: req.user!._id, name: req.user!.name },
    };
    task.voiceNotes.push(note as unknown as (typeof task.voiceNotes)[number]);
    await task.save();

    await pushActivity(task, ws._id, String(req.user!._id), ActivityType.UPDATED, 'added a voice note');
    await invalidateBoard(String(board._id));

    const io = getIO();
    if (io) io.to(boardRoom(String(board._id))).emit('task:updated', { taskId: String(task._id) });

    res.status(201).json({ success: true, data: { note } });
  } catch (err) {
    next(err);
  }
}

export async function deleteVoiceNote(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const { boardId, taskId, noteId } = req.params;
    const board = await getBoardOrThrow(boardId);
    const ws = await ensureMember(String(board.workspace), String(req.user!._id));
    const task = await getTaskOrThrow(board, taskId);

    const notes = task.voiceNotes as unknown as Array<{ _id?: unknown; publicId: string; url: string; by: { _id: unknown } }>;
    const note = notes.find((n) => String(n._id) === String(noteId));
    if (!note) throw ApiError.notFound('Voice note not found');
    if (String(note.by._id) !== String(req.user!._id)) {
      throw ApiError.forbidden('You can only delete your own voice notes');
    }

    task.voiceNotes = notes.filter((n) => String(n._id) !== String(noteId)) as unknown as typeof task.voiceNotes;
    await task.save();
    await pushActivity(task, ws._id, String(req.user!._id), ActivityType.UPDATED, 'removed a voice note');
    await invalidateBoard(String(board._id));
    await destroyAll([note]);

    const io = getIO();
    if (io) io.to(boardRoom(String(board._id))).emit('task:updated', { taskId: String(task._id) });

    res.json({ success: true, data: { deleted: true } });
  } catch (err) {
    next(err);
  }
}
