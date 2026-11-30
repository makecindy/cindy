/**
 * Owner-scoped sync bookkeeping for one account + Chat Server endpoint: room ids,
 * mirror cursors and uploaded preference hashes. Never authoritative data; losing
 * it only costs a re-check against the server.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { userDataPath } from '../userDataPath.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';
import { companionAutomationRestoreIssues, type CompanionLog } from './types.js';

/** One id per Cindy installation, shared by the desktop and Node Host assemblies. */
export function companionInstallationId(): string {
  const file = userDataPath('companion-installation-id');
  try {
    const stored = readAtomicFileSync(file)?.trim();
    if (stored && /^[0-9a-f-]{36}$/.test(stored)) return stored;
  } catch { /* regenerate below */ }
  const created = randomUUID();
  atomicWriteFileSync(file, created);
  return created;
}

/** Owner-scoped list of demoted companions, read before the server answers. */
export function companionShadowStore() {
  const file = () => ownerScopedUserDataPath('companion-cloud', 'shadowed.json');
  return {
    read(): string[] {
      try {
        const value = JSON.parse(readAtomicFileSync(file()) ?? '[]');
        return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
      } catch { return []; }
    },
    write(ids: string[]) { atomicWriteFileSync(file(), JSON.stringify([...ids].sort())); },
  };
}

const pref = z.object({
  hash: z.string(),
  revision: z.number().int().nonnegative(),
  /** Store entries only: the preference revision the stored value supersedes. */
  prefRevision: z.number().int().nonnegative().optional(),
  /**
   * This device had exactly this value locally (uploaded it, or applied it while taking over).
   * Only such keys may be tombstoned by the uploader or deleted locally by a cloud tombstone;
   * keys that merely exist on the server never are.
   */
  local: z.boolean().optional(),
});
const bot = z.object({
  actorId: z.string(),
  roomId: z.string().optional(),
  /** Last canonical message handed to the room, ordered by (createdAt, id). */
  mirror: z.object({
    sessionId: z.string(), createdAt: z.number(), id: z.string(),
    /** Recently imported local message ids, so the trailing re-scan does not re-send them. */
    recent: z.array(z.string()).optional(),
  }).optional(),
  /**
   * Older history of the Session (before the mirror cursor) uploaded so far, so the room holds the
   * whole conversation, not only what happened since mirroring began. Rows strictly after it, up to
   * the mirror cursor, are still to go; `done` once it reached the cursor.
   */
  backfill: z.object({ sessionId: z.string(), createdAt: z.number(), id: z.string(), done: z.boolean().optional() }).optional(),
  prefs: z.record(z.string(), pref).default({}),
  /** Revisions were read back from the server once (after a fresh or lost state file). */
  prefsSeeded: z.boolean().optional(),
  /** The same per value for the companion store (store.ts), whose revisions are its own. */
  stored: z.record(z.string(), pref).optional(),
  storeSeeded: z.boolean().optional(),
  /** Local restore failed for these cloud keys. No local value or deletion may replace them. */
  restoreBlockedKeys: z.array(z.string()).optional(),
  /** Last take-over's unsupported project schedules, for the settings projection. */
  automationRestoreIssues: z.record(z.string(), z.enum(companionAutomationRestoreIssues)).optional(),
  /** This computer gave the companion away; never re-register it as home here. */
  demoted: z.boolean().optional(),
  /** Cloud history was added while the canonical Session was busy; rebuild at the next idle point. */
  pendingRebuild: z.boolean().optional(),
  /** The never-synced local copy was backed up before a take-over; retries do not back it up again. */
  backedUp: z.boolean().optional(),
  /** Owner-approved correction for an unfinished restore; local/account scoped, persisted before hand-over. */
  profileCorrection: z.object({
    homeDeviceId: z.string(),
    /** Present while awaiting a remote hand-over from this home so a stale pre-move reconcile preserves it. */
    fromHomeDeviceId: z.string().optional(),
    version: z.string(),
    values: z.object({ identitySource: z.string().max(12000).optional(), userContextSource: z.string().max(12000).optional() }),
    backedUp: z.boolean().optional(),
    /** Once restored, the uploader owns retries. Drop this only after its profile revision advances. */
    restored: z.object({ preference: z.number(), store: z.number() }).optional(),
  }).optional(),
  /**
   * What the last take-over could not keep of the old setup (cloud-companions.md §2): shown once
   * after the move, then cleared by the owner.
   */
  arrivalNotices: z.array(z.enum(['permissions', 'model', 'model_setup', 'partial_content'])).optional(),
  /** Room file holding each skill file's content (by sha256), so unchanged files are not sent again. */
  skillFileMedia: z.record(z.string(), z.string()).optional(),
  /** Skill files the cloud does not have, learned at take-over; passed on until this computer has them. */
  skillFileGaps: z.record(z.string(), z.object({ omitted: z.array(z.string()), truncated: z.boolean().optional(), stale: z.record(z.string(), z.string()).optional() })).optional(),
  /** Deleted here while this computer was the home; disable the cloud actor until it succeeds. */
  retirePending: z.boolean().optional(),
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
}) {
  const io = options.io ?? defaultIo;
  let data: z.infer<typeof file> | undefined;
  const load = () => {
    if (data) return data;
    try {
      const raw = io.read(options.filePath);
      data = raw ? file.parse(JSON.parse(raw)) : { version: 1, bots: {} };
    } catch (error) {
      // A damaged bookkeeping file must never stop chat; start over and re-check.
      options.log?.warn('Companion sync state unreadable; starting empty', { error: error instanceof Error ? error.name : 'UNKNOWN' });
      data = { version: 1, bots: {} };
    }
    return data;
  };
  return {
    bot: (botId: string): CompanionBotState | null => load().bots[botId] ?? null,
    isDemoted: (botId: string) => load().bots[botId]?.demoted === true,
    demotedBotIds: (): string[] => Object.entries(load().bots).flatMap(([botId, entry]) => entry.demoted ? [botId] : []),
    botForRoom: (roomId: string): string | null =>
      Object.entries(load().bots).find(([, entry]) => entry.roomId === roomId)?.[0] ?? null,
    /**
     * Mutate one companion's entry and persist atomically. The new state applies in this run even
     * when the disk write fails (e.g. a full disk): a demotion must never wait on it. Every update
     * writes the whole file, so the next one retries the lost write.
     */
    update(botId: string, actorId: string, mutate: (entry: CompanionBotState) => void): CompanionBotState {
      if (options.current && !options.current()) throw new Error('OWNER_CHANGED');
      const state = load();
      const previous = state.bots[botId];
      // A different actor for the same local id is a different cloud companion.
      const entry: CompanionBotState = previous && previous.actorId === actorId
        ? structuredClone(previous) : { actorId, prefs: {} };
      mutate(entry);
      const next = { ...state, bots: { ...state.bots, [botId]: bot.parse(entry) } };
      data = next;
      try {
        io.write(options.filePath, JSON.stringify(next));
      } catch (error) {
        options.log?.warn('Companion sync state not saved; will retry', { code: (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN' });
      }
      return next.bots[botId]!;
    },
  };
}

export type CompanionCloudState = ReturnType<typeof createCompanionCloudState>;
