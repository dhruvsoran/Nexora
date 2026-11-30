import { Server, Socket } from 'socket.io';
import jwt from 'jsonwebtoken';
import { Workspace, MemberDoc } from '../models/Workspace.js';
import { Board } from '../models/Board.js';
import { Channel, ChannelType } from '../models/Channel.js';
import { verifyAccessToken } from '../services/token.js';
import { isValidObjectId } from 'mongoose';
import { User } from '../models/User.js';
import { setIO, getIO, boardRoom, workspaceRoom, userRoom } from '../services/socketService.js';
import { isMember } from '../services/membership.js';
import { config } from '../config/index.js';

export function setupSocket(io: Server): void {
  setIO(io);

  io.use(async (socket: Socket, next) => {
    try {
      const token = socket.handshake.auth?.token as string | undefined;
      if (!token) {
        next(new Error('Unauthorized'));
        return;
      }
      const payload = verifyAccessToken(token);
      const user = await User.findById(payload.sub).select('status').lean();
      if (!user || user.status === 'suspended') {
        next(new Error('Unauthorized'));
        return;
      }
      socket.data.userId = payload.sub;
      next();
    } catch (err) {
      if (err instanceof jwt.TokenExpiredError) next(new Error('Token expired'));
      else next(new Error('Unauthorized'));
    }
  });

  io.on('connection', async (socket: Socket) => {
    const userId: string = socket.data.userId;

    // Personal room: notifications and DM unread pings are emitted to user:<id>.
    socket.join(userRoom(userId));

    try {
      const workspaces = await Workspace.find({ 'members.user': userId }).select('_id').lean();
      for (const ws of workspaces) {
        const wsId = String(ws._id);
        socket.join(workspaceRoom(wsId));
        // Only announce when this is the user's first live connection (not every extra tab).
        if ((await socketCountForUser(io, userId)) === 1) {
          io.to(workspaceRoom(wsId)).emit('presence:update', { workspaceId: wsId, userId, online: true });
        }
      }
    } catch {
      // presence is best-effort; connection still works
    }

    socket.on('channel:join', async (channelId: unknown) => {
      if (typeof channelId !== 'string' || !isValidObjectId(channelId)) return;
      const allowed = await canJoinChannel(channelId, userId);
      if (allowed) socket.join(`channel:${channelId}`);
    });

    socket.on('channel:leave', (channelId: unknown) => {
      if (typeof channelId === 'string') socket.leave(`channel:${channelId}`);
    });

    socket.on('board:join', async (boardId: unknown) => {
      if (typeof boardId !== 'string' || !isValidObjectId(boardId)) return;
      const allowed = await canJoinBoard(boardId, userId);
      if (allowed) socket.join(boardRoom(boardId));
    });

    socket.on('board:leave', (boardId: unknown) => {
      if (typeof boardId === 'string') socket.leave(boardRoom(boardId));
    });

    socket.on('typing', (data: { channelId?: unknown; isTyping?: unknown }) => {
      const channelId = data?.channelId;
      // Only sockets that were allowed into the channel room may broadcast typing to it.
      if (typeof channelId !== 'string' || !socket.rooms.has(`channel:${channelId}`)) return;
      socket.to(`channel:${channelId}`).emit('typing', {
        channelId,
        userId,
        isTyping: Boolean(data.isTyping),
      });
    });

    socket.on('disconnect', async () => {
      // The user stays online while any other tab/device is still connected.
      if ((await socketCountForUser(io, userId)) > 0) return;
      for (const room of socket.data.leftRooms ?? []) {
        if (typeof room === 'string' && room.startsWith('ws:')) {
          io.to(room).emit('presence:update', { workspaceId: room.slice(3), userId, online: false });
        }
      }
    });

    // socket.rooms is already empty inside "disconnect", so remember the rooms just before.
    socket.on('disconnecting', () => {
      socket.data.leftRooms = [...socket.rooms];
    });
  });
}

async function socketCountForUser(io: Server, userId: string): Promise<number> {
  const sockets = await io.in(userRoom(userId)).fetchSockets();
  return sockets.length;
}

/** Online = has at least one live socket in the workspace room. No Redis set to go stale. */
export async function getOnlineUserIds(workspaceId: string): Promise<Set<string>> {
  const io = getIO();
  if (!io) return new Set();
  try {
    const sockets = await io.in(workspaceRoom(workspaceId)).fetchSockets();
    return new Set(sockets.map((s) => String(s.data.userId)));
  } catch {
    return new Set();
  }
}

/** Call after a user is added to a workspace so their open sockets start receiving its events. */
export function addUserToWorkspaceRooms(userId: string, workspaceId: string): void {
  getIO()?.in(userRoom(userId)).socketsJoin(workspaceRoom(workspaceId));
}

/** Call after a user is removed from a workspace so they stop receiving its board/chat events. */
export async function removeUserFromWorkspaceRooms(userId: string, workspaceId: string): Promise<void> {
  const io = getIO();
  if (!io) return;
  const [boards, channels] = await Promise.all([
    Board.find({ workspace: workspaceId }).select('_id').lean(),
    Channel.find({ workspace: workspaceId }).select('_id').lean(),
  ]);
  const rooms = [
    workspaceRoom(workspaceId),
    ...boards.map((b) => boardRoom(String(b._id))),
    ...channels.map((c) => `channel:${String(c._id)}`),
  ];
  io.in(userRoom(userId)).socketsLeave(rooms);
}

export { userRoom };

export async function canJoinChannel(channelId: string, userId: string): Promise<boolean> {
  try {
    const channel = await Channel.findById(channelId).select('workspace type members');
    if (!channel) return false;
    if (channel.type === ChannelType.DIRECT && !(channel.members ?? []).some((m) => String(m) === String(userId))) {
      return false;
    }
    const ws = await Workspace.findById(channel.workspace).select('members');
    if (!ws) return false;
    return isMember(ws.members as unknown as MemberDoc[], userId);
  } catch {
    return false;
  }
}

export async function canJoinBoard(boardId: string, userId: string): Promise<boolean> {
  try {
    const board = await Board.findById(boardId).select('workspace');
    if (!board) return false;
    const ws = await Workspace.findById(board.workspace).select('members');
    if (!ws) return false;
    return isMember(ws.members as unknown as MemberDoc[], userId);
  } catch {
    return false;
  }
}

export function isConfiguredForRedis() {
  return Boolean(config.redisUrl);
}