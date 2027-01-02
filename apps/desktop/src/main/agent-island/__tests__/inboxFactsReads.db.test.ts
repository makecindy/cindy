import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@cindy/maker-core';
import { createDrizzleProxy } from '../../localDb/client/drizzleProxy';
import type { DbClient } from '../../localDb/client/DbClient';
import type { DbTransport } from '../../localDb/client/DbTransport';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current';

const readSessionRow = vi.hoisted(() => vi.fn(async () => null));

vi.mock('electron', () => ({
  app: { getPreferredSystemLanguages: () => ['en'], getLocale: () => 'en', on: vi.fn(), getPath: () => '/nonexistent' },
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  dialog: {}, shell: {}, ipcMain: { handle: vi.fn(), on: vi.fn() },
  screen: { on: vi.fn(), getAllDisplays: () => [], getPrimaryDisplay: () => null },
}));
vi.mock('../../localDb/ipc/sessions.js', () => ({ getSessionRowSnapshot: readSessionRow, patchSessionMetaInDb: vi.fn() }));
vi.mock('../../localDb/sessionFlagRegistry', () => ({
  isSessionNotificationsMutedSync: () => false, isSessionHiddenSync: () => false, isPersistedOrcaWorkerSessionSync: () => false,
}));
vi.mock('../../device-link/index.js', () => ({ remoteInvoke: vi.fn() }));
vi.mock('../../device-link/notificationDismissalHost', () => ({ retireReadMobileNotifications: vi.fn(), retireAnsweredMobileNotifications: vi.fn() }));
vi.mock('../archiveConfirmation.js', () => ({ confirmIslandArchive: vi.fn() }));
vi.mock('../../im/binding.js', () => ({ bindingStore: { findByTarget: () => null } }));
vi.mock('../../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: () => ({ ownerStamp: { dataOwnerId: 'test-owner', ownerGeneration: 1 } }),
  isDataOwnerBroadcastScopeCurrent: () => true, getSafeDataOwnerPushStamp: () => undefined, tapWindowBroadcast: vi.fn(),
}));

import { AgentIslandService } from '../service';
import { writeCompletedUnreadHandoff } from '../completedUnreadHandoff';

const TASKS = 35;
const QUEUE_CAPACITY = 128 + 512;
const start = Date.parse('2026-01-01T00:00:00.000Z');
const taskIds = Array.from({ length: TASKS }, (_, index) => `task-${index}`);

let userDataDir: string;
let storageScope: { userDataDir: string; ownerId: string } | null;
let sqlite: Database.Database;
let service: AgentIslandService;
let refuse: boolean;
let gate: Promise<void> | null;
let replyDelayMs: number;
let transport: DbTransport;
let sent: number;
let refused: number;
let active: number;
let peak: number;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-facts-reads-'));
  storageScope = null;
  refuse = false;
  gate = null;
  replyDelayMs = 0;
  sent = refused = active = peak = 0;
  sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, source TEXT, pinned_at INTEGER, snoozed_until INTEGER, snoozed_at INTEGER,
      user_send_at INTEGER, last_turn_ended_at INTEGER, last_activity_at INTEGER, inbox_handled_at INTEGER, last_turn_inbox_policy TEXT,
      project_dir TEXT, working_dir TEXT, worktree_path TEXT, im_channel TEXT, im_bot_context_id TEXT, im_user_id TEXT,
      feishu_bot_app_id TEXT, feishu_open_id TEXT);
    CREATE TABLE bot_session_links (session_id TEXT, bot_id TEXT, role TEXT);
    CREATE TABLE messages (session_id TEXT, role TEXT, client_id TEXT, agent_meta TEXT, created_at INTEGER, rewind_at INTEGER);
    CREATE TABLE schedules (id TEXT, status TEXT, manual INTEGER, target_session_id TEXT, next_fire_at INTEGER);
    CREATE TABLE schedule_runs (id TEXT, schedule_id TEXT, session_id TEXT, fired_at INTEGER, status TEXT, read_at INTEGER,
      pre_run_hook_result TEXT, error_msg TEXT, result_text TEXT, cost_attribution TEXT);
  `);
  const insert = sqlite.prepare("INSERT INTO sessions (id, status, source, last_activity_at) VALUES (?, 'active', 'desktop', ?)");
  for (const id of taskIds) insert.run(id, start);
  transport = {
    async send<R>(op: string, args: unknown): Promise<R> {
      sent += 1;
      if (refuse || active >= QUEUE_CAPACITY) {
        refused += 1;
        throw new Error(`db worker RPC queue overloaded: op="${op}" inFlight=128 queued=512`);
      }
      active += 1;
      peak = Math.max(peak, active);
      try {
        const { sql, params } = args as { sql: string; params: unknown[] };
        const rows = sqlite.prepare(sql).raw().all(...params);
        await gate;
        if (replyDelayMs) await new Promise((resolve) => setTimeout(resolve, replyDelayMs));
        return rows as R;
      } finally { active -= 1; }
    },
    on() {}, onTerminated() {}, async close() {},
  };
  installDatabase();
  service = new AgentIslandService({
    getMainWindow: () => null,
    getManualUnreadStorageScope: () => storageScope,
    nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
  });
  service.setEnabled(false);
  for (const sessionId of taskIds) {
    const meta = { sessionId, agentKind: 'codex' as const };
    service.handleUserPrompt(meta, 'check the build');
    service.handleAgentEvent(meta, { type: 'text', source: 'codex', data: { text: 'Done.', isFinal: true } } as AgentEvent);
    service.handleAgentEvent(meta, { type: 'done', source: 'codex', data: { result: 'done' } } as AgentEvent);
  }
});

afterEach(() => {
  service.resetRuntimeState();
  clearCurrentDbClient();
  sqlite.close();
  fs.rmSync(userDataDir, { recursive: true, force: true });
  vi.useRealTimers();
});

function installDatabase(): void {
  setCurrentDbClient({ drizzle: createDrizzleProxy(transport) } as unknown as DbClient, 'test-owner');
}
const unread = () => service.getForegroundTaskActivity().unreadCount;
const archive = (id: string) => sqlite.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run(id);
async function loadAll(): Promise<void> {
  unread();
  await vi.advanceTimersByTimeAsync(0);
  sent = refused = peak = 0;
}

describe('inbox facts reads under database load', () => {
  it('reads all tasks of one overview together', async () => {
    expect(sent).toBe(0);
    for (let round = 0; round < 5; round += 1) unread();
    await vi.advanceTimersByTimeAsync(0);
    expect(unread()).toBe(TASKS);
    expect(sent).toBeLessThanOrEqual(2);
  });

  it('bounds reads while the database refuses them and catches up on its own', async () => {
    archive('task-0');
    refuse = true;
    for (let round = 0; round < 5; round += 1) {
      expect(unread()).toBe(TASKS);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(sent).toBeLessThanOrEqual(1);
    for (let second = 0; second < 60; second += 1) {
      unread();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(sent).toBeLessThanOrEqual(20);

    refuse = false;
    const changed = vi.fn();
    service.subscribeTaskOverview(changed);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(changed).toHaveBeenCalled();
    expect(unread()).toBe(TASKS - 1);
  });

  it('does not re-read every task for each automation event while earlier reads are still queued', async () => {
    await loadAll();
    service.subscribeTaskOverview(() => { service.getLocalTaskOverview(); });
    const slow = Promise.withResolvers<void>();
    gate = slow.promise;
    for (let event = 0; event < 23; event += 1) {
      service.handleScheduleEvent({ type: 'changed', scheduleId: `schedule-${event}` });
      await vi.advanceTimersByTimeAsync(0);
    }
    expect({ refused, overCapacity: peak >= QUEUE_CAPACITY }).toEqual({ refused: 0, overCapacity: false });
    expect(peak).toBeLessThanOrEqual(2);

    archive('task-0');
    gate = null;
    slow.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(unread()).toBe(TASKS - 1);
    expect(sent).toBeLessThanOrEqual(8);
  });

  it('keeps using loaded facts while a refresh is refused', async () => {
    archive('task-0');
    await loadAll();
    expect(unread()).toBe(TASKS - 1);
    refuse = true;
    archive('task-1');
    service.handleScheduleEvent({ type: 'changed', scheduleId: 'schedule' });
    expect(unread()).toBe(TASKS - 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(unread()).toBe(TASKS - 1);

    refuse = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(unread()).toBe(TASKS - 2);
  });

  it('shows a task archived during the retry delay without waiting for the delay', async () => {
    await loadAll();
    service.subscribeTaskOverview(() => { service.getLocalTaskOverview(); });
    refuse = true;
    service.handleScheduleEvent({ type: 'changed', scheduleId: 'schedule' });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toBe(1);

    refuse = false;
    archive('task-0');
    service.handleSessionInboxFactsChanged('task-0');
    await vi.advanceTimersByTimeAsync(0);
    expect(unread()).toBe(TASKS - 1);
    expect(sent).toBeLessThanOrEqual(3);
  });

  it('does not read tasks again that were closed while their read was running', async () => {
    await loadAll();
    const slow = Promise.withResolvers<void>();
    gate = slow.promise;
    service.handleScheduleEvent({ type: 'changed', scheduleId: 'first' });
    unread();
    service.handleScheduleEvent({ type: 'changed', scheduleId: 'second' });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toBe(1);
    for (const id of taskIds) service.handleSessionClosed(id);
    slow.resolve();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toBe(2);
  });

  it('settles on tasks that no longer exist instead of reading them again', async () => {
    sqlite.exec("DELETE FROM sessions WHERE id = 'task-0'");
    service.subscribeTaskOverview(() => { service.getLocalTaskOverview(); });
    for (let second = 0; second < 60; second += 1) {
      unread();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(sent).toBeLessThanOrEqual(2);
  });

  it('still learns new facts when automation events arrive faster than reads finish', async () => {
    archive('task-0');
    replyDelayMs = 2_000;
    service.subscribeTaskOverview(() => { service.getLocalTaskOverview(); });
    unread();
    for (let second = 0; second < 20; second += 1) {
      service.handleScheduleEvent({ type: 'changed', scheduleId: `schedule-${second}` });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(unread()).toBe(TASKS - 1);
  });

  it('stops retrying once every refused task is closed, even if nobody reads the overview', async () => {
    refuse = true;
    unread();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toBe(1);
    for (const id of taskIds) service.handleSessionClosed(id);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toBe(1);
  });

  it('retries only inbox facts, not the details of other tasks that are still missing', async () => {
    writeCompletedUnreadHandoff(userDataDir, 'test-owner', taskIds.map((id) => (
      { sessionId: `restored-${id}`, completionToken: `token-${id}`, completedAt: start })));
    storageScope = { userDataDir, ownerId: 'test-owner' };
    refuse = true;
    readSessionRow.mockClear();
    unread();
    expect(readSessionRow).toHaveBeenCalledTimes(TASKS);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readSessionRow).toHaveBeenCalledTimes(TASKS);
    expect(sent).toBeGreaterThan(1);
    expect(sent).toBeLessThanOrEqual(20);
  });

  it.each([false, true])('asks for a fresh overview once when the database recovers (facts changed: %s)', async (factsChanged) => {
    await loadAll();
    if (factsChanged) archive('task-0');
    refuse = true;
    service.handleScheduleEvent({ type: 'changed', scheduleId: 'schedule' });
    unread();
    await vi.advanceTimersByTimeAsync(0);
    const changed = vi.fn(() => { service.getLocalTaskOverview(); });
    service.subscribeTaskOverview(changed);
    refuse = false;
    await vi.advanceTimersByTimeAsync(500);
    expect(changed).toHaveBeenCalledOnce();
  });

  it('reads again after the database is reinstalled for the same account', async () => {
    await loadAll();
    expect(unread()).toBe(TASKS);
    archive('task-0');
    installDatabase();
    unread();
    await vi.advanceTimersByTimeAsync(0);
    expect(unread()).toBe(TASKS - 1);
  });
});
