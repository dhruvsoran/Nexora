import { Types } from 'mongoose';
import { ApiError } from './ApiError.js';
import { WorkspaceRole } from '../models/Workspace.js';

/** Strict 24-hex ObjectId check (Types.ObjectId.isValid also accepts any 12-char string). */
export function isObjectId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value) && Types.ObjectId.isValid(value);
}

export function assertObjectId(value: unknown, label = 'id'): string {
  const str = value instanceof Types.ObjectId ? String(value) : value;
  if (!isObjectId(str)) throw ApiError.badRequest(`Invalid ${label}`);
  return str;
}

/** Roles that can be granted through invites / role changes. Ownership is transferred, never granted. */
export const GRANTABLE_ROLES = [WorkspaceRole.ADMIN, WorkspaceRole.MEMBER] as const;

export function parseGrantableRole(role: unknown, fallback: WorkspaceRole = WorkspaceRole.MEMBER): WorkspaceRole {
  if (role === undefined || role === null || role === '') return fallback;
  if (!(GRANTABLE_ROLES as readonly string[]).includes(String(role))) {
    throw ApiError.badRequest('Role must be "admin" or "member"');
  }
  return role as WorkspaceRole;
}

/**
 * Only https URLs served by Cloudinary are accepted as file links. This blocks
 * javascript:/data: links and arbitrary phishing URLs from being stored as "attachments".
 */
export function isSafeFileUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && (url.hostname === 'res.cloudinary.com' || url.hostname.endsWith('.cloudinary.com'));
  } catch {
    return false;
  }
}

export type CleanAttachment = { publicId: string; url: string; name: string; size: number };

export function sanitizeAttachment(input: unknown): CleanAttachment {
  const a = (input ?? {}) as Record<string, unknown>;
  if (typeof a.publicId !== 'string' || !a.publicId.trim()) throw ApiError.badRequest('Attachment publicId is required');
  if (!isSafeFileUrl(a.url)) throw ApiError.badRequest('Attachment URL must be an uploaded file');
  return {
    publicId: a.publicId.slice(0, 300),
    url: a.url as string,
    name: typeof a.name === 'string' ? a.name.slice(0, 200) : '',
    size: Number(a.size) > 0 ? Number(a.size) : 0,
  };
}

export function sanitizeAttachments(input: unknown): CleanAttachment[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw ApiError.badRequest('attachments must be an array');
  if (input.length > 20) throw ApiError.badRequest('Too many attachments');
  return input.map(sanitizeAttachment);
}

export function sanitizeLabels(input: unknown): string[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw ApiError.badRequest('labels must be an array');
  return [...new Set(input.map((l) => String(l).trim().slice(0, 40)).filter(Boolean))].slice(0, 20);
}

/** Accepts the client's `completed` flag as an alias for `done`; drops client-made temporary ids. */
export function sanitizeSubtasks(input: unknown): Array<{ _id?: Types.ObjectId; title: string; done: boolean }> {
  if (!Array.isArray(input)) throw ApiError.badRequest('subtasks must be an array');
  if (input.length > 100) throw ApiError.badRequest('Too many subtasks');
  return input
    .map((raw) => {
      const s = (raw ?? {}) as Record<string, unknown>;
      const title = String(s.title ?? '').trim().slice(0, 200);
      const done = Boolean(s.done ?? s.completed);
      return isObjectId(s._id) ? { _id: new Types.ObjectId(s._id), title, done } : { title, done };
    })
    .filter((s) => s.title);
}
