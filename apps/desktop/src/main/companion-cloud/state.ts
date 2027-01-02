import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { userDataPath } from '../userDataPath.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';
import type { CompanionLog } from './types.js';

export function companionInstallationId(): string {
  const file = userDataPath('companion-installation-id');
  try {
    const stored = readAtomicFileSync(file)?.trim();
    if (stored && /^[0-9a-f-]{36}$/.test(stored)) return stored;
  } catch { }
  const created = randomUUID();
  atomicWriteFileSync(file, created);
  return created;
}

export function companionShadowStore(repair = true) {
  const file = () => ownerScopedUserDataPath('companion-cloud', 'shadowed.json');
  return {
    read(): string[] {
      try {
        const value = JSON.parse(readAtomicFileSync(file(), { repair }) ?? '[]');
        return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
      } catch { return []; }
    },
    write(ids: string[]) { atomicWriteFileSync(file(), JSON.stringify([...ids].sort())); },
  };
}

const pref = z.object({
  hash: z.string(),
  revision: z.number().int().nonnegative(),
  prefRevision: z.number().int().nonnegative().optional(),
  local: z.boolean().optional(),
  clearedAtMs: z.number().int().positive().optional(),
});
const bot = z.object({
  actorId: z.string(),
  roomId: z.string().optional(),
  mirror: z.object({
    sessionId: z.string(), createdAt: z.number(), id: z.string(),
    recent: z.array(z.string()).optional(),
  }).optional(),
  backfill: z.object({ sessionId: z.string(), createdAt: z.number(), id: z.string(), done: z.boolean().optional() }).optional(),
  prefs: z.record(z.string(), pref).default({}),
  prefsSeeded: z.boolean().optional(),
  stored: z.record(z.string(), pref).optional(),
  storeSeeded: z.boolean().optional(),
  restoreBlockedKeys: z.array(z.string()).optional(),
  automationRestoreIssues: z.record(z.string(), z.string()).optional(),
  demoted: z.boolean().optional(),
  pendingRebuild: z.boolean().optional(),
  backedUp: z.boolean().optional(),
  profileCorrection: z.object({
    homeDeviceId: z.string(), version: z.string(),
    values: z.object({ identitySource: z.string().max(12000).optional(), userContextSource: z.string().max(12000).optional() }),
    backedUp: z.boolean().optional(),
    restored: z.object({ preference: z.number(), store: z.number() }).optional(),
  }).optional(),
  arrivalNotices: z.array(z.enum(['permissions', 'model', 'model_setup', 'partial_content'])).optional(),
  skillFileMedia: z.record(z.string(), z.string()).optional(),
  skillFileGaps: z.record(z.string(), z.object({ omitted: z.array(z.string()), truncated: z.boolean().optional(), stale: z.record(z.string(), z.string()).optional() })).optional(),
  retirePending: z.boolean().optional(),
  retireDisposition: z.enum(['purge', 'keep_project']).optional(),
  retireUnassigned: z.boolean().optional(),
  retireMarkerPending: z.boolean().optional(),
  cloudClear: z.object({ stage: z.enum(['values', 'room']), before: z.string().optional(), disablePending: z.literal(true).optional() }).optional(),
  cloudCleared: z.boolean().optional(),
  localPrunedBefore: z.number().optional(),
});
const file = z.object({ version: z.literal(1), bots: z.record(z.string(), bot) });

export type CompanionBotState = z.infer<typeof bot>;

export interface CompanionCloudStateIo {
  read: (filePath: string) => string | null;
  write: (filePath: string, contents: string) => void;
}

const defaultIo: CompanionCloudStateIo = { read: readAtomicFileSync, write: atomicWriteFileSync };

export function createCompanionCloudState(options: {
  filePath: string;
  current?: () => boolean;
  log?: CompanionLog;
  io?: CompanionCloudStateIo;
  repairOnRead?: boolean;
}) {
  const io = options.io ?? (options.repairOnRead === false
    ? { ...defaultIo, read: (filePath: string) => readAtomicFileSync(filePath, { repair: false }) } : defaultIo);
  let data: z.infer<typeof file> | undefined;
  const load = () => {
    if (data) return data;
    try {
      const raw = io.read(options.filePath);
      data = raw ? file.parse(JSON.parse(raw)) : { version: 1, bots: {} };
    } catch (error) {
      options.log?.warn('Companion sync state unreadable; starting empty', { error: error instanceof Error ? error.name : 'UNKNOWN' });
      data = { version: 1, bots: {} };
    }
    return data;
  };
  return {
    bot: (botId: string): CompanionBotState | null => load().bots[botId] ?? null,
    isDemoted: (botId: string) => load().bots[botId]?.demoted === true,
    demotedBotIds: (): string[] => Object.entries(load().bots).flatMap(([botId, entry]) => entry.demoted ? [botId] : []),
    clearingBotIds: (): string[] => Object.entries(load().bots).flatMap(([botId, entry]) => entry.cloudClear ? [botId] : []),
    botForRoom: (roomId: string): string | null =>
      Object.entries(load().bots).find(([, entry]) => entry.roomId === roomId)?.[0] ?? null,
    update(botId: string, actorId: string, mutate: (entry: CompanionBotState) => void,
      persistence?: { required: boolean }): CompanionBotState {
      if (options.current && !options.current()) throw new Error('OWNER_CHANGED');
      const state = load();
      const previous = state.bots[botId];
      const entry: CompanionBotState = previous && previous.actorId === actorId
        ? structuredClone(previous) : { actorId, prefs: {} };
      mutate(entry);
      const next = { ...state, bots: { ...state.bots, [botId]: bot.parse(entry) } };
      try {
        io.write(options.filePath, JSON.stringify(next));
      } catch (error) {
        if (persistence?.required) throw error;
        options.log?.warn('Companion sync state not saved; will retry', { code: (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN' });
      }
      data = next;
      return next.bots[botId]!;
    },
  };
}

export type CompanionCloudState = ReturnType<typeof createCompanionCloudState>;

export function deferCompanionRetirement(botId: string, options: {
  keepLocalProject?: boolean; expectedActorId?: string; repairOnRead?: boolean;
}): void {
  const directory = ownerScopedUserDataPath('companion-cloud');
  let names: string[];
  try { names = readdirSync(directory); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const name of names) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    const state = createCompanionCloudState({ filePath: path.join(directory, name), repairOnRead: options.repairOnRead });
    const entry = state.bot(botId);
    if (!entry || entry.demoted || (options.expectedActorId && entry.actorId !== options.expectedActorId)) continue;
    state.update(botId, entry.actorId, next => {
      next.retirePending = true;
      next.retireDisposition = options.keepLocalProject ? 'keep_project' : 'purge';
    }, { required: true });
  }
}
