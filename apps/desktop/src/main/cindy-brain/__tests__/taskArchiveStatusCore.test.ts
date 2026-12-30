import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readArchiveStatusForTask } from '../taskArchiveStatusCore';
import { listTaskArchiveCards, type GhostCardDb } from '../cardStoreDb';
import { optedInArchiveStatus } from '../../git-context/taskArchivePrStatusCore';
import type { SessionPrRef } from '../../git-context/prRefsStore';
import { readTaskArchiveHumanState } from '../../localDb/historyChangeCheck';
import type { DbClient } from '../../localDb/client/DbClient';
import { createTaskManagementStore } from '../../task-management/store';
import type { PrStatusResult } from '@cindy/maker-shared';

const AUTO_CARD = '<button data-ghost-task-archive="o/r#9" data-ghost-task-archive-auto></button>';
const AUTO_CARD_10 = '<button data-ghost-task-archive="o/r#10" data-ghost-task-archive-auto></button>';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const tempDirs: string[] = [];
const openDbs: Database.Database[] = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function mergedPr(prNumber: number, mergedAt?: string): PrStatusResult {
  return {
    ok: true,
    provider: 'github',
    host: 'github.com',
    owner: 'o',
    repo: 'r',
    prNumber,
    status: 'merged',
    title: `#${prNumber}`,
    htmlUrl: `https://github.com/o/r/pull/${prNumber}`,
    branch: `feat-${prNumber}`,
    unresolvedCount: 0,
    metadata: mergedAt ? { merged_at: mergedAt } : undefined,
  };
}

function openPr(prNumber: number): PrStatusResult {
  return {
    ok: true,
    provider: 'github',
    host: 'github.com',
    owner: 'o',
    repo: 'r',
    prNumber,
    status: 'open',
    title: `#${prNumber}`,
    htmlUrl: `https://github.com/o/r/pull/${prNumber}`,
    branch: `feat-${prNumber}`,
    unresolvedCount: 0,
  };
}

function prRef(prNumber: number): SessionPrRef {
  return {
    id: `ref-${prNumber}`,
    sessionId: 's',
    provider: 'github',
    host: 'github.com',
    owner: 'o',
    repo: 'r',
    prNumber,
    url: `https://github.com/o/r/pull/${prNumber}`,
    firstSeenAt: 1000,
    lastSeenAt: 1000,
    pinned: false,
    priority: 0,
    manuallyAdded: false,
    associationSource: 'card',
    associationOrigin: null,
    removedAt: null,
  };
}

describe('readArchiveStatusForTask', () => {
  it('suppresses auto-archive when the task was restored after its PRs were already merged', async () => {
    const mergedAt = Date.parse('2026-12-16T08:02:00Z');
    const restoredAt = Date.parse('2026-12-30T03:00:00Z');
    const result = await readArchiveStatusForTask('s', {
      eligible: () => true,
      cards: async () => [{ html: AUTO_CARD, updatedAt: mergedAt }],
      restoredAt: () => restoredAt,
      revision: async () => ({ revision: 'rev-1', lastHumanAt: mergedAt - 60_000 }),
      status: (_id, keys) => optedInArchiveStatus([prRef(9)], keys, async () => [mergedPr(9, '2026-12-16T08:02:00Z')]),
    });
    expect(result).toEqual({ status: 'disabled', optedOut: true });
  });

  it('still suppresses auto-archive even if an already-merged card was refreshed after restore', async () => {
    const mergedAt = Date.parse('2026-12-16T08:02:00Z');
    const restoredAt = Date.parse('2026-12-30T03:00:00Z');
    const result = await readArchiveStatusForTask('s', {
      eligible: () => true,
      cards: async () => [{ html: AUTO_CARD, updatedAt: restoredAt + 60_000 }],
      restoredAt: () => restoredAt,
      revision: async () => ({ revision: 'rev-1', lastHumanAt: mergedAt - 60_000 }),
      status: (_id, keys) => optedInArchiveStatus([prRef(9)], keys, async () => [mergedPr(9, '2026-12-16T08:02:00Z')]),
    });
    expect(result).toEqual({ status: 'disabled', optedOut: true });
  });

  it('re-enables auto-archive when a PR merges after the task was restored', async () => {
    const restoredAt = Date.parse('2026-12-30T03:00:00Z');
    const mergedAtIso = '2026-12-30T03:15:00Z';
    const result = await readArchiveStatusForTask('s', {
      eligible: () => true,
      cards: async () => [{ html: AUTO_CARD, updatedAt: restoredAt - 60_000 }],
      restoredAt: () => restoredAt,
      revision: async () => ({ revision: 'rev-1', lastHumanAt: restoredAt + 60_000 }),
      status: (_id, keys) => optedInArchiveStatus([prRef(9)], keys, async () => [mergedPr(9, mergedAtIso)]),
    });
    expect(result).toEqual({ status: 'ready', humanRevision: 'rev-1' });
  });

  it('keeps waiting while a restored task still has an open PR', async () => {
    const restoredAt = Date.parse('2026-12-30T03:00:00Z');
    const result = await readArchiveStatusForTask('s', {
      eligible: () => true,
      cards: async () => [{ html: AUTO_CARD, updatedAt: restoredAt - 60_000 }],
      restoredAt: () => restoredAt,
      revision: async () => ({ revision: 'rev-1', lastHumanAt: restoredAt - 120_000 }),
      status: (_id, keys) => optedInArchiveStatus([prRef(9)], keys, async () => [openPr(9)]),
    });
    expect(result).toEqual({ status: 'waiting', hasUnmergedPr: true, humanRevision: 'rev-1' });
  });

  it('falls back to card updatedAt when merged_at is unavailable after a restore', async () => {
    const restoredAt = Date.parse('2026-12-30T03:00:00Z');
    const stale = await readArchiveStatusForTask('s', {
      eligible: () => true,
      cards: async () => [{ html: AUTO_CARD, updatedAt: restoredAt - 1_000 }],
      restoredAt: () => restoredAt,
      revision: async () => ({ revision: 'rev-1', lastHumanAt: restoredAt - 5_000 }),
      status: (_id, keys) => optedInArchiveStatus([prRef(9)], keys, async () => [mergedPr(9)]),
    });
    expect(stale).toEqual({ status: 'disabled', optedOut: true });

    const fresh = await readArchiveStatusForTask('s', {
      eligible: () => true,
      cards: async () => [{ html: AUTO_CARD, updatedAt: restoredAt + 1_000 }],
      restoredAt: () => restoredAt,
      revision: async () => ({ revision: 'rev-1', lastHumanAt: restoredAt - 5_000 }),
      status: (_id, keys) => optedInArchiveStatus([prRef(9)], keys, async () => [mergedPr(9)]),
    });
    expect(fresh).toEqual({ status: 'ready', humanRevision: 'rev-1' });
  });

  it('fails closed when restore state is unreadable', async () => {
    const result = await readArchiveStatusForTask('s', {
      eligible: () => true,
      cards: async () => [{ html: AUTO_CARD, updatedAt: 1_000 }],
      restoredAt: () => null,
      revision: async () => ({ revision: 'rev-1', lastHumanAt: 500 }),
      status: (_id, keys) => optedInArchiveStatus([prRef(9)], keys, async () => [mergedPr(9, '2026-12-16T08:02:00Z')]),
    });
    expect(result).toEqual({ status: 'disabled' });
  });

  it('suppresses auto-archive when the user continued chatting after the latest PR merged', async () => {
    const mergedAt = Date.parse('2026-12-16T08:02:00Z');
    const result = await readArchiveStatusForTask('s', {
      eligible: () => true,
      cards: async () => [{ html: AUTO_CARD, updatedAt: mergedAt }],
      revision: async () => ({ revision: 'rev-after', lastHumanAt: mergedAt + 1_000 }),
      status: (_id, keys) => optedInArchiveStatus([prRef(9)], keys, async () => [mergedPr(9, '2026-12-16T08:02:00Z')]),
    });
    expect(result).toEqual({ status: 'disabled', optedOut: true });
  });

  it('allows auto-archive when the latest human message happened before the latest PR merged', async () => {
    const mergedAt = Date.parse('2026-12-16T08:02:00Z');
    const result = await readArchiveStatusForTask('s', {
      eligible: () => true,
      cards: async () => [{ html: AUTO_CARD, updatedAt: mergedAt - 60_000 }],
      revision: async () => ({ revision: 'rev-before', lastHumanAt: mergedAt - 1_000 }),
      status: (_id, keys) => optedInArchiveStatus([prRef(9)], keys, async () => [mergedPr(9, '2026-12-16T08:02:00Z')]),
    });
    expect(result).toEqual({ status: 'ready', humanRevision: 'rev-before' });
  });

  it('uses the newest merged_at across multiple PRs and avoids stale fallback when any merged PR lacks merged_at', async () => {
    const oldMerge = '2026-12-16T08:02:00Z';
    const restoredAt = Date.parse('2026-12-30T03:00:00Z');
    const newMerge = '2026-12-30T04:00:00Z';
    const reenabled = await readArchiveStatusForTask('s', {
      eligible: () => true,
      cards: async () => [
        { html: AUTO_CARD, updatedAt: Date.parse(oldMerge) },
        { html: AUTO_CARD_10, updatedAt: restoredAt + 1_000 },
      ],
      restoredAt: () => restoredAt,
      revision: async () => ({ revision: 'rev-2', lastHumanAt: restoredAt + 60_000 }),
      status: (_id, keys) =>
        optedInArchiveStatus([prRef(9), prRef(10)], keys, async () => [
          mergedPr(9, oldMerge),
          mergedPr(10, newMerge),
        ]),
    });
    expect(reenabled).toEqual({ status: 'ready', humanRevision: 'rev-2' });

    const missingSecondTimestampWithFreshCard = await readArchiveStatusForTask('s', {
      eligible: () => true,
      cards: async () => [
        { html: AUTO_CARD, updatedAt: Date.parse(oldMerge) },
        { html: AUTO_CARD_10, updatedAt: restoredAt + 2_000 },
      ],
      restoredAt: () => restoredAt,
      revision: async () => ({ revision: 'rev-2', lastHumanAt: restoredAt - 10_000 }),
      status: (_id, keys) =>
        optedInArchiveStatus([prRef(9), prRef(10)], keys, async () => [
          mergedPr(9, oldMerge),
          mergedPr(10),
        ]),
    });
    expect(missingSecondTimestampWithFreshCard).toEqual({ status: 'ready', humanRevision: 'rev-2' });

    const missingSecondTimestampWithStaleCards = await readArchiveStatusForTask('s', {
      eligible: () => true,
      cards: async () => [
        { html: AUTO_CARD, updatedAt: Date.parse(oldMerge) },
        { html: AUTO_CARD_10, updatedAt: restoredAt - 1_000 },
      ],
      restoredAt: () => restoredAt,
      revision: async () => ({ revision: 'rev-2', lastHumanAt: restoredAt - 10_000 }),
      status: (_id, keys) =>
        optedInArchiveStatus([prRef(9), prRef(10)], keys, async () => [
          mergedPr(9, oldMerge),
          mergedPr(10),
        ]),
    });
    expect(missingSecondTimestampWithStaleCards).toEqual({ status: 'disabled', optedOut: true });
  });

  it('catches in-flight restore, pin, unreadable restore store, and new human reply during PR status lookup', async () => {
    const mergedAtIso = '2026-12-30T03:00:00Z';
    const mergedAt = Date.parse(mergedAtIso);

    let restoredValue: number | null | undefined = undefined;
    let humanState: { revision: string; lastHumanAt: number | null } | undefined = {
      revision: 'rev-1',
      lastHumanAt: mergedAt - 10_000,
    };

    const runWithMutation = async (mutate: () => void) => {
      const started = deferred();
      const finish = deferred();
      const pending = readArchiveStatusForTask('s', {
        eligible: () => true,
        cards: async () => [{ html: AUTO_CARD, updatedAt: mergedAt }],
        restoredAt: () => restoredValue,
        revision: async () => humanState,
        status: async (_id, keys) => {
          started.resolve();
          await finish.promise;
          return optedInArchiveStatus([prRef(9)], keys, async () => [mergedPr(9, mergedAtIso)]);
        },
      });
      await started.promise;
      mutate();
      finish.resolve();
      return pending;
    };

    expect(await runWithMutation(() => { restoredValue = mergedAt + 5_000; }))
      .toEqual({ status: 'disabled', optedOut: true });

    restoredValue = undefined;
    expect(await runWithMutation(() => { restoredValue = null; }))
      .toEqual({ status: 'disabled' });

    restoredValue = undefined;
    expect(await runWithMutation(() => { humanState = undefined; }))
      .toEqual({ status: 'disabled' });

    humanState = { revision: 'rev-1', lastHumanAt: mergedAt - 10_000 };
    expect(await runWithMutation(() => { humanState = { revision: 'rev-2', lastHumanAt: mergedAt + 1_000 }; }))
      .toEqual({ status: 'disabled', optedOut: true });
  });

  it.each([1, 2])('blocks archive when a reply arrives during lookup %i and a merge timestamp is missing', async (replyAt) => {
    let lookup = 0;
    const mergedAt = '2026-12-30T03:00:00Z';
    const before = Date.parse(mergedAt) - 1000;
    let human = { revision: 'original', lastHumanAt: before };
    const read = () => readArchiveStatusForTask('s', {
      eligible: () => true,
      cards: async () => [{ html: AUTO_CARD }, { html: AUTO_CARD_10 }],
      revision: async () => human,
      status: async (_id, keys) => {
        lookup += 1;
        if (lookup === replyAt) human = { revision: 'reply', lastHumanAt: before + 2000 };
        return optedInArchiveStatus([prRef(9), prRef(10)], keys, async () => [mergedPr(9, mergedAt), mergedPr(10)]);
      },
    });
    if (replyAt === 2) expect(await read()).toEqual({ status: 'ready', humanRevision: 'original' });
    expect(await read()).toEqual({ status: 'disabled' });
  });

  it('integrates real SQLite cards/messages and real task-management store across restore, continued chat, pinning, and corrupt settings', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-pr-auto-archive-int-'));
    tempDirs.push(dir);
    const store = createTaskManagementStore({
      filePath: (name) => path.join(dir, name),
      scopeKey: () => 'owner:1',
    });

    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    sqlite.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, pinned_at INTEGER);
      CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, created_at INTEGER, rewind_at INTEGER, agent_meta TEXT);
      CREATE TABLE ghost_cards (call_id TEXT PRIMARY KEY, ghost_id TEXT NOT NULL, session_id TEXT, html TEXT NOT NULL, height INTEGER NOT NULL, v INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL);
    `);

    const dbClient = {
      queryOne: async (sql: string, params: unknown[]) => sqlite.prepare(sql).get(...params),
    } as DbClient;
    const ghostDb = drizzle(sqlite) as unknown as GhostCardDb;

    const oldMergeIso = '2026-12-16T08:02:00Z';
    const oldMergeMs = Date.parse(oldMergeIso);
    const newMergeIso = '2026-12-30T04:00:00Z';
    const newMergeMs = Date.parse(newMergeIso);

    sqlite.prepare("INSERT INTO sessions VALUES ('s', 'active', NULL)").run();
    sqlite.prepare("INSERT INTO messages VALUES ('m1', 's', 'user', ?, NULL, NULL)").run(oldMergeMs - 60_000);
    sqlite.prepare("INSERT INTO ghost_cards VALUES ('c1', 'cindy-github', 's', ?, 120, 1, ?)").run(AUTO_CARD, oldMergeMs);

    const lookup = vi.fn(async (refs: SessionPrRef[]) =>
      refs.map((ref) => (ref.prNumber === 9 ? mergedPr(9, oldMergeIso) : mergedPr(10, newMergeIso))),
    );
    let currentRefs: SessionPrRef[] = [prRef(9)];

    const readStatus = () =>
      readArchiveStatusForTask('s', {
        eligible: () => true,
        cards: (id) => listTaskArchiveCards(id, ghostDb),
        restoredAt: (id) => store.restoredAtFor(id),
        revision: (id) => readTaskArchiveHumanState(id, dbClient),
        status: (_id, keys) => optedInArchiveStatus(currentRefs, keys, lookup),
      });

    const initial = await readStatus();
    expect(initial.status).toBe('ready');
    expect(initial.humanRevision).toBeTruthy();

    await store.restored(['s'], Date.parse('2026-12-30T03:00:00Z'));
    expect(await readStatus()).toEqual({ status: 'disabled', optedOut: true });

    currentRefs = [prRef(9), prRef(10)];
    sqlite.prepare("INSERT INTO ghost_cards VALUES ('c2', 'cindy-github', 's', ?, 120, 1, ?)").run(AUTO_CARD_10, newMergeMs);
    expect((await readStatus()).status).toBe('ready');

    sqlite.prepare("INSERT INTO messages VALUES ('m2', 's', 'user', ?, NULL, NULL)").run(newMergeMs + 30_000);
    expect(await readStatus()).toEqual({ status: 'disabled', optedOut: true });

    lookup.mockClear();
    sqlite.prepare("UPDATE sessions SET pinned_at = ? WHERE id = 's'").run(newMergeMs + 60_000);
    expect(await readStatus()).toEqual({ status: 'disabled' });
    expect(lookup).not.toHaveBeenCalled();

    sqlite.prepare("UPDATE sessions SET pinned_at = NULL WHERE id = 's'").run();
    fs.writeFileSync(path.join(dir, 'task-management.json'), '{corrupt');
    expect(await readStatus()).toEqual({ status: 'disabled' });
    expect(lookup).not.toHaveBeenCalled();
  });
});
