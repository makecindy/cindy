import { mkdirSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';

function readPrimary<T>(file: string, schema: z.ZodType<T>): T | null {
  try {
    const raw = readBoundedFileNoFollowSync(file, 4 * 1024 * 1024, { containWithin: realpathSync(ownerScopedUserDataPath()) });
    if (!raw) throw new Error('WORKSPACE_UNVERIFIED');
    return schema.parse(JSON.parse(raw.toString('utf8')));
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
const workspace = z.object({ projectDir: z.string().nullable().optional(), workDir: z.string(), branch: z.string().nullable(), ownerSessionId: z.string().nullable() });
const record = z.object({ projectDir: z.string().nullable(), fallbackDir: z.string().optional(), plans: z.record(z.string(), workspace), autoContinue: z.boolean().optional(),
  startedHere: z.array(z.string()).max(50).optional(),
  attachmentAfter: z.record(z.string(), z.string().regex(/^\d+$/)).optional(),
  rejectedHistory: z.record(z.string(), z.record(z.string(), z.string().regex(/^\d+$/))).optional(),
  errorReadAt: z.number().int().nonnegative().optional() });
export function chatServerWorkspaces(endpoint: string, actorId: string, current: () => boolean) {
  const root = ownerScopedUserDataPath('chat-workspace-settings', createHash('sha256').update(`${endpoint}\n${actorId}`).digest('hex'));
  const file = (room: string) => path.join(root, `${z.string().uuid().parse(room)}.json`);
  const check = () => { if (!current()) throw new Error('OWNER_CHANGED'); };
  return {
    readPrimary(room: string) { check(); return readPrimary(file(room), record); },
    read(room: string): z.infer<typeof record> | null {
      check(); const raw = readAtomicFileSync(file(room));
      return raw ? record.parse(JSON.parse(raw)) : null;
    },
    save(room: string, value: z.infer<typeof record>) {
      check(); mkdirSync(root, { recursive: true, mode: 0o700 });
      atomicWriteFileSync(file(room), JSON.stringify(record.parse(value)));
    },
  };
}

export function chatServerAutoContinueRooms(endpoint: string, actorId: string, current: () => boolean) {
  const root = ownerScopedUserDataPath('chat-workspace-settings', createHash('sha256').update(`${endpoint}\n${actorId}`).digest('hex'));
  const file = path.join(root, 'auto-continue-rooms.json');
  const rooms = z.array(z.string().uuid());
  const check = () => { if (!current()) throw new Error('OWNER_CHANGED'); };
  return {
    readPrimary() { check(); return readPrimary(file, rooms) ?? []; },
    read(): string[] {
      check();
      const raw = readAtomicFileSync(file);
      return raw ? rooms.parse(JSON.parse(raw)) : [];
    },
    save(ids: string[]) {
      check(); mkdirSync(root, { recursive: true, mode: 0o700 });
      atomicWriteFileSync(file, JSON.stringify(rooms.parse(ids)));
    },
  };
}

const quote = z.object({ messageId: z.string().uuid(), authorName: z.string(), authorKind: z.enum(['user', 'bot']), excerpt: z.string(),
  attachmentCount: z.number().int().nonnegative(), attachmentName: z.string().nullable(), sequence: z.number().int().positive().nullable() });
const liveTaskCard = z.object({
  roomId: z.string().uuid(), botId: z.string().uuid(), threadRootId: z.string().uuid().nullable(),
  taskId: z.string(), deviceId: z.string().nullable(), title: z.string(), requesterName: z.string(), botName: z.string(),
  state: z.enum(['running', 'waiting', 'idle', 'failed']), prUrl: z.string().optional(), summary: z.string().optional(),
  revision: z.number().int().positive(), createdAt: z.number(),
  quote: quote.optional(),
  requesterId: z.string().uuid().nullable(),
  lastLine: z.string().optional(),
  turns: z.array(z.string()).optional(),
  outbox: z.array(z.object({ op: z.string(), kind: z.enum(['reply', 'result']), text: z.string(),
    deduplicateRequester: z.literal(true).optional(),
    postText: z.string().optional(),
    attempts: z.number().int().nonnegative().optional(), retryAt: z.number().optional() })).optional(),
  openerTaskId: z.string().optional(),
  answers: z.array(z.string()).optional(),
  threadSeenSeq: z.string().regex(/^\d+$/).optional(),
  editRetryAt: z.number().optional(),
});
export type ChatLiveTaskCardRecord = z.infer<typeof liveTaskCard>;
let taskCardsRead: { file: string; stamp: string; cards: Record<string, ChatLiveTaskCardRecord> } | null = null;
const fileStamp = (file: string) => {
  try { const s = statSync(file); return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`; } catch { return null; }
};
export function chatServerTaskCards(endpoint: string, actorId: string, current: () => boolean) {
  const file = ownerScopedUserDataPath('chat-workspace-settings', createHash('sha256').update(`${endpoint}\n${actorId}`).digest('hex'), 'task-cards.json');
  const forget = () => { if (taskCardsRead?.file === file) taskCardsRead = null; };
  const check = () => { if (!current()) { forget(); throw new Error('OWNER_CHANGED'); } };
  return {
    read(): Record<string, ChatLiveTaskCardRecord> {
      check();
      const stamp = fileStamp(file);
      if (stamp && taskCardsRead?.file === file && taskCardsRead.stamp === stamp) return { ...taskCardsRead.cards };
      forget();
      const raw = readAtomicFileSync(file);
      if (!raw) return {};
      const parsed = z.record(z.string(), liveTaskCard).safeParse(JSON.parse(raw));
      if (!parsed.success) return {};
      const read = fileStamp(file);
      if (read && read === stamp) taskCardsRead = { file, stamp: read, cards: parsed.data };
      return { ...parsed.data };
    },
    save(value: Record<string, ChatLiveTaskCardRecord>) {
      check(); mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      forget();
      atomicWriteFileSync(file, JSON.stringify(value));
    },
  };
}

const assistantSession = z.object({
  sessionId: z.string().min(1), resolved: z.boolean().optional(), projectDir: z.string().nullable(),
  deliveredSeq: z.record(z.string(), z.string().regex(/^\d+$/)).optional(),
});
export type ChatAssistantSessionRecord = z.infer<typeof assistantSession>;
export function chatServerAssistantSessions(endpoint: string, actorId: string, current: () => boolean) {
  const file = ownerScopedUserDataPath('chat-workspace-settings', createHash('sha256').update(`${endpoint}\n${actorId}`).digest('hex'), 'group-cindy-sessions.json');
  const check = () => { if (!current()) throw new Error('OWNER_CHANGED'); };
  return {
    read(): Record<string, ChatAssistantSessionRecord> {
      check(); const raw = readAtomicFileSync(file);
      if (!raw) return {};
      const parsed = z.record(z.string(), assistantSession).safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : {};
    },
    save(value: Record<string, ChatAssistantSessionRecord>) {
      check(); mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      atomicWriteFileSync(file, JSON.stringify(value));
    },
  };
}
