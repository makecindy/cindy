import { mkdirSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';
import { assistantKeyRoomId } from './groupAssistantSessionIdsCore.js';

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
    read(room: string, options?: { repair?: boolean }): z.infer<typeof record> | null {
      check(); const raw = readAtomicFileSync(file(room), options);
      return raw ? record.parse(JSON.parse(raw)) : null;
    },
    save(room: string, value: z.infer<typeof record>) {
      check(); mkdirSync(root, { recursive: true, mode: 0o700 });
      atomicWriteFileSync(file(room), JSON.stringify(record.parse(value)));
    },
    remove(room: string) {
      check();
      const target = file(room);
      try {
        rmSync(`${target}.bak`, { force: true });
        rmSync(target, { force: true });
      } catch {}
    },
    listRooms(): string[] {
      check();
      try {
        return readdirSync(root).flatMap(entry => {
          if (!entry.endsWith('.json')) return [];
          const candidate = entry.slice(0, -5);
          return z.string().uuid().safeParse(candidate).success ? [candidate] : [];
        });
      } catch {
        return [];
      }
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
    read(options?: { repair?: boolean }): string[] {
      check();
      const raw = readAtomicFileSync(file, options);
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
  messageId: z.string().uuid().optional(),
  embedded: z.boolean().optional(),
  allowsTaskReturn: z.boolean().optional(),
  returnAuthorized: z.boolean().optional(),
  roomId: z.string().uuid(), botId: z.string().uuid(), threadRootId: z.string().uuid().nullable(),
  taskId: z.string(), deviceId: z.string().nullable(), title: z.string(), requesterName: z.string(), botName: z.string(),
  state: z.enum(['running', 'waiting', 'idle', 'failed']), prUrl: z.string().optional(), summary: z.string().optional(),
  revision: z.number().int().positive(), createdAt: z.number(),
  quote: quote.optional(),
  requesterId: z.string().uuid().nullable(),
  lastLine: z.string().optional(),
  resultMentionOp: z.string().nullish(),
  turns: z.array(z.string()).optional(),
  returnedInputs: z.array(z.string()).optional(),
  outbox: z.array(z.object({ op: z.string(), kind: z.enum(['reply', 'result']), text: z.string(),
    inputId: z.string().optional(),
    deduplicateRequester: z.literal(true).optional(),
    postText: z.string().optional(),
    attempts: z.number().int().nonnegative().optional(), retryAt: z.number().optional() })).optional(),
  openerTaskId: z.string().optional(),
  answers: z.array(z.string()).optional(),
  threadSeenSeq: z.string().regex(/^\d+$/).optional(),
  editRetryAt: z.number().optional(),
});
export type ChatLiveTaskCardRecord = z.infer<typeof liveTaskCard>;
const privateTaskReturns = z.record(z.string(), z.object({
  openerTaskId: z.string(), deviceId: z.string().nullable(), createdAt: z.number(),
  target: z.object({ roomId: z.string().uuid(), botId: z.string().uuid(), requesterId: z.string().uuid().nullable() }),
}));
export type ChatPrivateTaskReturnRecord = z.infer<typeof privateTaskReturns>[string];
const pendingTaskTerminal = z.object({
  sessionId: z.string(), activeInputClientId: z.string().nullable(), outcome: z.enum(['done', 'error']),
  resultText: z.string(), resultMessageClientId: z.string().nullable().optional(),
});
const pendingTaskCards = z.record(z.string(), z.object({
  taskId: z.string().optional(), openerTaskId: z.string(), deviceId: z.string().nullable(), createdAt: z.number(),
  target: privateTaskReturns.valueType.shape.target.nullable(),
  allowsTaskReturn: z.boolean().optional(),
  reply: liveTaskCard.pick({ taskId: true, title: true, deviceId: true, requesterName: true, botName: true, state: true,
    roomId: true, botId: true, requesterId: true, threadRootId: true }).extend({
    executionId: z.string(), epoch: z.number().int(), contextSeq: z.string().regex(/^\d+$/).optional(),
  }).optional(),
  turns: z.array(z.tuple([pendingTaskTerminal, z.boolean()])),
  answers: z.array(pendingTaskTerminal),
  returnedInputs: z.array(z.string()).optional(),
}));
export type ChatPendingTaskCardRecord = z.infer<typeof pendingTaskCards>[string];
let taskCardsRead: { file: string; stamp: string; cards: Record<string, ChatLiveTaskCardRecord> } | null = null;
const fileStamp = (file: string) => {
  try { const s = statSync(file); return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`; } catch { return null; }
};
export function chatServerTaskCards(endpoint: string, actorId: string, current: () => boolean) {
  const file = ownerScopedUserDataPath('chat-workspace-settings', createHash('sha256').update(`${endpoint}\n${actorId}`).digest('hex'), 'task-cards.json');
  const privateFile = path.join(path.dirname(file), 'private-task-returns.json');
  const pendingFile = path.join(path.dirname(file), 'pending-task-cards.json');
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
    readPrivateOpeners(): Record<string, ChatPrivateTaskReturnRecord> {
      check();
      const raw = readAtomicFileSync(privateFile);
      if (!raw) return {};
      const parsed = privateTaskReturns.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : {};
    },
    savePrivateOpeners(value: Record<string, ChatPrivateTaskReturnRecord>) {
      check(); mkdirSync(path.dirname(privateFile), { recursive: true, mode: 0o700 });
      atomicWriteFileSync(privateFile, JSON.stringify(value));
    },
    readPendingCards(): Record<string, ChatPendingTaskCardRecord> {
      check();
      const raw = readAtomicFileSync(pendingFile);
      if (!raw) return {};
      const parsed = pendingTaskCards.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : {};
    },
    savePendingCards(value: Record<string, ChatPendingTaskCardRecord>) {
      check(); mkdirSync(path.dirname(pendingFile), { recursive: true, mode: 0o700 });
      atomicWriteFileSync(pendingFile, JSON.stringify(pendingTaskCards.parse(value)));
    },
    removeRoom(roomId: string) {
      check();
      const validId = z.string().uuid().parse(roomId);
      const cards = this.read();
      const keptCards = Object.fromEntries(Object.entries(cards).filter(([, entry]) => entry.roomId !== validId));
      if (Object.keys(keptCards).length !== Object.keys(cards).length) this.save(keptCards);
      const pending = this.readPendingCards();
      const keptPending = Object.fromEntries(Object.entries(pending).filter(([, entry]) => entry.reply?.roomId !== validId));
      if (Object.keys(keptPending).length !== Object.keys(pending).length) this.savePendingCards(keptPending);
    },
  };
}

const assistantSession = z.object({
  sessionId: z.string().min(1), resolved: z.boolean().optional(), projectDir: z.string().nullable(),
  deliveredSeq: z.record(z.string(), z.string().regex(/^\d+$/)).optional(),
  previousSessionIds: z.array(z.string().min(1)).optional(),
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
    remove(roomId: string): string[] {
      check();
      const validId = z.string().uuid().parse(roomId);
      const sessions = this.read();
      const removedIds = new Set<string>();
      for (const [key, entry] of Object.entries(sessions)) {
        if (assistantKeyRoomId(key) !== validId) continue;
        removedIds.add(entry.sessionId);
        for (const previousId of entry.previousSessionIds ?? []) removedIds.add(previousId);
        delete sessions[key];
      }
      if (removedIds.size) this.save(sessions);
      return [...removedIds];
    },
  };
}
