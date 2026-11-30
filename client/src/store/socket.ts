import { useSyncExternalStore } from 'react';
import { io, Socket } from 'socket.io-client';
import { useAuthStore } from './auth';
import { API_ORIGIN, refreshAccessToken } from '../api/client';

let socket: Socket | null = null;
const listeners = new Set<() => void>();
// Rooms are per-connection on the server, so remember them and re-join after every reconnect.
const boardRooms = new Set<string>();
const channelRooms = new Set<string>();

function notify() {
  for (const l of listeners) l();
}

export function connectSocket(): Socket | null {
  if (socket) return socket;
  if (!useAuthStore.getState().accessToken) return null;

  socket = io(API_ORIGIN || '/', {
    // A callback (not a fixed object) so every reconnect sends the *current* access token.
    // Previously the token from the first connect was reused, so after 15 minutes every
    // reconnect was rejected as expired and real-time updates stopped until a full reload.
    auth: (cb) => cb({ token: useAuthStore.getState().accessToken }),
    withCredentials: true,
    transports: ['websocket', 'polling'],
  });

  socket.on('connect', () => {
    for (const id of boardRooms) socket?.emit('board:join', id);
    for (const id of channelRooms) socket?.emit('channel:join', id);
  });

  socket.on('connect_error', async (err) => {
    if (err.message !== 'Token expired') return;
    const token = await refreshAccessToken().catch(() => null);
    if (token) socket?.connect();
  });

  notify();
  return socket;
}

export function getSocket(): Socket | null {
  return socket;
}

/** React hook that re-renders when the socket is created or torn down. */
export function useSocket(): Socket | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => socket
  );
}

export function disconnectSocket(): void {
  socket?.disconnect();
  socket = null;
  boardRooms.clear();
  channelRooms.clear();
  notify();
}

// Drop the socket whenever the session ends (logout, or a failed token refresh).
useAuthStore.subscribe((state, prev) => {
  if (prev.accessToken && !state.accessToken) disconnectSocket();
});

export function joinBoardRoom(boardId: string): void {
  boardRooms.add(boardId);
  socket?.emit('board:join', boardId);
}

export function leaveBoardRoom(boardId: string): void {
  boardRooms.delete(boardId);
  socket?.emit('board:leave', boardId);
}

export function joinChannelRoom(channelId: string): void {
  channelRooms.add(channelId);
  socket?.emit('channel:join', channelId);
}

export function leaveChannelRoom(channelId: string): void {
  channelRooms.delete(channelId);
  socket?.emit('channel:leave', channelId);
}

export function sendTyping(channelId: string, isTyping: boolean): void {
  socket?.emit('typing', { channelId, isTyping });
}
