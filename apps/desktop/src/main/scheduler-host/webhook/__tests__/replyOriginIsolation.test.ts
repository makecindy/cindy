import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Scheduler, type Schedule, type ScheduleRun, type ScheduleStorage } from '@cindy/maker-scheduler';

const state = vi.hoisted(() => ({
  root: '',
  sockets: [] as Array<EventEmitter & {
    readonly OPEN: number;
    readyState: number;
    sent: string[];
    closed: boolean;
    send(payload: string): void;
    close(): void;
    terminate(): void;
  }>,
}));

vi.mock('ws', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  class FakeWebSocket extends Emitter {
    readonly OPEN = 1;
    readyState = 1;
    sent: string[] = [];
    closed = false;

    constructor() {
      super();
      state.sockets.push(this);
    }

    send(payload: string) {
      this.sent.push(payload);
    }

    close() {
      this.closed = true;
      this.readyState = 3;
    }

    terminate() {
      this.close();
    }
  }
  return { default: FakeWebSocket };
});
vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'test',
    encryptString: (value: string) => Buffer.from(`enc:${value}`),
    decryptString: (value: Buffer) => value.toString().replace(/^enc:/, ''),
  },
}));
vi.mock('../../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...parts: string[]) => path.join(state.root, ...parts),
}));
vi.mock('../../../plugin-oauth/identityStore.js', () => ({ oauthSecureStorageAvailable: () => true }));

import { isDeviceLinkInvoke, runDeviceLinkInvokeContext, runOutsideDeviceLinkInvokeContext } from '../../../device-link/invoke-context.js';
import { admitTaskAction, hasTaskActionAuthorization, runOutsideTaskActionContext } from '../../../maker-ipc/taskActionAuthorization.js';
import { ScheduleReplyOrigins, withoutScheduleReplyOrigin, withScheduleReplyOrigin } from '../../replyOrigin.js';
import { ScheduleWebhookHost } from '../index.js';
import { publishPluginEvent } from '../pluginEvents.js';

function createReplyOriginGuardedStorage() {
  const schedules = new Map<string, Schedule>();
  const runs = new Map<string, ScheduleRun>();
  const originRecords = new Map<string, string>();
  const replyOrigins = new ScheduleReplyOrigins(() => ({
    assertCurrent() {},
    async read(id: string) {
      return originRecords.get(id) ?? null;
    },
    async write(id: string, value: string) {
      originRecords.set(id, value);
    },
  }));

  const storage: ScheduleStorage = {
    async list(filter) {
      const all = [...schedules.values()].map((item) => structuredClone(item));
      return filter?.status ? all.filter((item) => item.status === filter.status) : all;
    },
    async listActive() {
      return [...schedules.values()].filter((item) => item.status === 'active').map((item) => structuredClone(item));
    },
    async get(id) {
      const found = schedules.get(id);
      return found ? structuredClone(found) : null;
    },
    async insert(schedule) {
      const commit = await replyOrigins.prepare(schedule.id, schedule.targetSessionId);
      schedules.set(schedule.id, structuredClone(schedule));
      await commit();
      return structuredClone(schedule);
    },
    async update(id, patch, expected) {
      const commit = await replyOrigins.prepare(id, patch.targetSessionId, Object.hasOwn(patch, 'targetSessionId'));
      const current = schedules.get(id);
      if (!current) return null;
      if (expected && (current.nextFireAt !== expected.nextFireAt || current.status !== expected.status)) {
        return null;
      }
      const updated = { ...current, ...patch };
      schedules.set(id, structuredClone(updated));
      await commit();
      return structuredClone(updated);
    },
    async delete(id) {
      schedules.delete(id);
    },
    async claimDueFire(id, expectedNextFireAt) {
      const current = schedules.get(id);
      if (!current || current.status !== 'active' || current.nextFireAt !== expectedNextFireAt) return null;
      const updated = { ...current, nextFireAt: undefined };
      schedules.set(id, updated);
      return structuredClone(updated);
    },
    async insertRun(run) {
      runs.set(run.id, structuredClone(run));
      return structuredClone(run);
    },
    async updateRun(id, patch) {
      const current = runs.get(id);
      if (!current) return null;
      const updated = { ...current, ...patch };
      runs.set(id, updated);
      return structuredClone(updated);
    },
    async listRuns(scheduleId) {
      return [...runs.values()].filter((run) => run.scheduleId === scheduleId).map((run) => structuredClone(run));
    },
    async getRun(id) {
      const run = runs.get(id);
      return run ? structuredClone(run) : null;
    },
    async markRunRead(runId) {
      const row = runs.get(runId);
      if (!row || row.readAt != null) return null;
      if (!['success', 'failed', 'aborted', 'interrupted'].includes(row.status)) return null;
      row.readAt = Date.now();
      return row.scheduleId;
    },
    async deleteRun(runId) {
      const current = runs.get(runId) ?? null;
      runs.delete(runId);
      return current ? structuredClone(current) : null;
    },
    async markRunningAsInterrupted() {
      return [];
    },
    async touchRunHeartbeats() {},
    async hasRunningRuns(scheduleId) {
      return [...runs.values()].some((run) => run.status === 'running' && (!scheduleId || run.scheduleId === scheduleId));
    },
    async hasFreshRunningRuns() {
      return false;
    },
    async hasUnfinishedRuns() {
      return false;
    },
  };

  return { storage, replyOrigins, schedules };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function flushMicrotasks(rounds = 32) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function useAlsPreservingFakeTimers() {
  vi.useFakeTimers();
  const fakeSetTimeout = globalThis.setTimeout;
  const fakeSetInterval = globalThis.setInterval;
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
    fakeSetTimeout(typeof callback === 'function' ? AsyncLocalStorage.bind(callback) : callback, delay, ...args)) as typeof setTimeout;
  globalThis.setInterval = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
    fakeSetInterval(typeof callback === 'function' ? AsyncLocalStorage.bind(callback) : callback, delay, ...args)) as typeof setInterval;
}

describe('scheduler reply-origin AsyncLocalStorage isolation', () => {
  beforeEach(() => {
    state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-reply-origin-isolation-'));
    state.sockets = [];
    useAlsPreservingFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T03:44:24.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    state.sockets = [];
    fs.rmSync(state.root, { recursive: true, force: true });
  });

  it('rearms deferred PR schedules on immediate and retry-timer webhook degradation without leaking caller replyOrigin', async () => {
    const prUrl = 'https://github.com/example/project/pull/42';
    const otherPrUrl = 'https://github.com/example/project/pull/99';
    const { storage, replyOrigins } = createReplyOriginGuardedStorage();
    const warnings: Array<{ message: string; meta?: unknown }> = [];
    const logger = {
      info: vi.fn(),
      warn: vi.fn((message: string, meta?: unknown) => {
        warnings.push({ message, meta });
      }),
      error: vi.fn(),
    };
    let skipNextCheckAt: number | undefined;
    const scheduler = new Scheduler({
      storage,
      runner: {
        fire: vi.fn(async () => ({
          sessionId: '',
          skipped: true,
          ...(skipNextCheckAt !== undefined ? { nextCheckAt: skipNextCheckAt } : {}),
        })),
      },
      clock: { now: () => Date.now() },
      logger,
      tickIntervalMs: 60_000,
    });

    let failFetch = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (failFetch) throw new TypeError('fetch failed');
      const url = String(input);
      if (url.endsWith('/endpoints')) return jsonResponse({ endpoints: [] });
      if (url.endsWith('/endpoints/released')) return jsonResponse({ released: [] });
      if (url.endsWith('/github') || url.endsWith('/github/repositories')) {
        return jsonResponse({
          available: true,
          login: 'octocat',
          endpointId: 'gh-ep-1',
          repositories: ['example/project'],
          prSubscriptions: true,
          deliveryHealthy: true,
        });
      }
      return jsonResponse({});
    });

    const host = new ScheduleWebhookHost(scheduler, logger, {
      remote: {
        baseUrl: () => 'https://webhook.example',
        isSignedIn: () => true,
        getAccessToken: async () => 'token-1',
        refreshAccessToken: async () => false,
        fetch: fetchMock as unknown as typeof fetch,
        socketOptions: async () => ({}),
        onGithubPrs: vi.fn(async () => {}),
        logger,
      },
    });

    const deferOtherPrSchedule = async () => {
      const target = Date.now() + 2 * 60 * 60_000;
      skipNextCheckAt = target;
      await scheduler.runNow(otherSchedule.id, {
        trigger: { kind: 'watch', source: 'pr-status', detail: otherPrUrl },
        deferToCaller: true,
      });
      skipNextCheckAt = undefined;
      expect((await storage.get(otherSchedule.id))?.nextFireAt).toBe(target);
      return target;
    };

    let otherSchedule!: Schedule;
    try {
      await scheduler.start();
      otherSchedule = await scheduler.create({
        name: 'Follow PR #99',
        prompt: 'Check PR #99',
        kind: 'cron',
        cronExpr: '*/5 * * * *',
        timezone: 'UTC',
        recurring: true,
        intervalMs: 5 * 60_000,
        agentKind: 'codex',
        useWorktree: false,
        targetSessionId: 'session-other',
        prTrigger: { url: otherPrUrl, change: 'any' },
        notify: { desktop: false, feishu: false },
      });
      const callerSchedule = await scheduler.create({
        name: 'Follow PR #42',
        prompt: 'Check PR #42',
        kind: 'cron',
        cronExpr: '*/5 * * * *',
        timezone: 'UTC',
        recurring: true,
        intervalMs: 5 * 60_000,
        agentKind: 'codex',
        useWorktree: false,
        targetSessionId: 'session-caller',
        prTrigger: { url: prUrl, change: 'any' },
        notify: { desktop: false, feishu: false },
      });

      await deferOtherPrSchedule();

      await host.start();
      await flushMicrotasks();
      expect(state.sockets).toHaveLength(1);
      state.sockets[0]!.emit('message', JSON.stringify({ type: 'welcome' }));
      await flushMicrotasks(64);
      expect(host.githubEventsHealthy(otherPrUrl)).toBe(true);
      expect(host.githubEventsHealthy(prUrl)).toBe(true);

      failFetch = true;
      const callerRequest = { sessionId: 'session-caller', clientId: 'client-pr-card' };
      await withScheduleReplyOrigin({ targetSessionId: 'session-caller', request: callerRequest }, async () => {
        await scheduler.update(callerSchedule.id, {
          targetSessionId: 'session-caller',
          prTrigger: { url: 'https://github.com/example/project/pull/43', change: 'any' },
        });
        await expect(storage.update(otherSchedule.id, { name: 'forbidden-cross-task' }))
          .rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
        await expect(storage.update(otherSchedule.id, { targetSessionId: 'session-other' }))
          .rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
      });

      await flushMicrotasks(64);

      expect(await replyOrigins.read(callerSchedule.id, 'session-caller')).toEqual(callerRequest);
      const afterImmediateDegradation = await storage.get(otherSchedule.id);
      expect(afterImmediateDegradation?.nextFireAt).toBeDefined();
      expect(afterImmediateDegradation!.nextFireAt!).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
      expect(warnings.some((entry) => JSON.stringify(entry).includes('CHANNEL_REPLY_SOURCE_UNAVAILABLE'))).toBe(false);

      failFetch = false;
      await vi.advanceTimersByTimeAsync(60_000);
      await flushMicrotasks(64);
      state.sockets.at(-1)?.emit('message', JSON.stringify({ type: 'welcome' }));
      await flushMicrotasks(64);
      expect(host.githubEventsHealthy(otherPrUrl)).toBe(true);

      await deferOtherPrSchedule();

      failFetch = true;
      await withScheduleReplyOrigin({ targetSessionId: 'session-caller', request: callerRequest }, async () => {
        await scheduler.create({
          name: 'Follow PR #44',
          prompt: 'Secondary follow',
          kind: 'cron',
          cronExpr: '*/5 * * * *',
          timezone: 'UTC',
          recurring: true,
          intervalMs: 5 * 60_000,
          agentKind: 'codex',
          useWorktree: false,
          targetSessionId: 'session-caller',
          prTrigger: { url: 'https://github.com/example/project/pull/44', change: 'any' },
          notify: { desktop: false, feishu: false },
        });
      });

      await flushMicrotasks(64);
      await deferOtherPrSchedule();
      await vi.advanceTimersByTimeAsync(60_000);
      await flushMicrotasks(64);

      const afterRetryDegradation = await storage.get(otherSchedule.id);
      expect(afterRetryDegradation?.nextFireAt).toBeDefined();
      expect(afterRetryDegradation!.nextFireAt!).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
      expect(warnings.some((entry) => JSON.stringify(entry).includes('CHANNEL_REPLY_SOURCE_UNAVAILABLE'))).toBe(false);
    } finally {
      await host.stop();
      await scheduler.stop();
    }
  });

  it('detaches webhook fire (runNow) and maxRuns auto-pause (pause) from caller replyOrigin, taskAction, and device-link ALS', async () => {
    const { storage } = createReplyOriginGuardedStorage();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    let fireSawTaskAction: boolean | undefined;
    let fireSawDeviceLink: boolean | undefined;
    const scheduler = new Scheduler({
      storage,
      runner: {
        fire: vi.fn(async () => {
          fireSawTaskAction = hasTaskActionAuthorization();
          fireSawDeviceLink = isDeviceLinkInvoke();
          return { sessionId: 'session-webhook' };
        }),
      },
      clock: { now: () => Date.now() },
      logger,
      tickIntervalMs: 60_000,
    });
    const host = new ScheduleWebhookHost(scheduler, logger, { local: true });

    try {
      await scheduler.start();
      await host.start();

      const decision = await admitTaskAction(
        { sessionId: 'session-caller', server: 'cindy_scheduler', tool: 'schedule_create', args: {} },
        { key: 'origin-turn', ownerInput: true, delegated: true, assertCurrent: async () => {} },
      );
      if (!decision.ok || !decision.run) throw new Error('expected task action admission');

      let createdId = '';
      await runDeviceLinkInvokeContext({ controllerDeviceId: 'mobile-1', channel: 'maker:schedule:create', controllerPlatform: 'ios' }, async () => {
        await decision.run!(async () => {
          await withScheduleReplyOrigin(
            { targetSessionId: 'session-caller', request: { sessionId: 'session-caller', clientId: 'client-1' } },
            async () => {
              const created = await scheduler.create({
                name: 'Plugin webhook once',
                prompt: 'Handle event',
                kind: 'cron',
                cronExpr: '0 9 * * *',
                timezone: 'UTC',
                recurring: true,
                manual: true,
                agentKind: 'codex',
                useWorktree: false,
                targetSessionId: 'session-caller',
                webhookTrigger: {
                  maxRuns: 1,
                  source: { preset: 'plugin', sources: [{ plugin: 'xd/xd-feishu', events: ['message.received'] }] },
                },
                notify: { desktop: false, feishu: false },
              });
              createdId = created.id;
              await flushMicrotasks(12);
              const accepted = await publishPluginEvent('xd/xd-feishu', {
                id: 'evt-1',
                type: 'message.received',
                occurredAt: Date.now(),
                data: { chatId: 'oc_1' },
              });
              expect(accepted).toEqual({ accepted: 1, duplicate: false });
            },
          );
        });
      });

      await vi.advanceTimersByTimeAsync(20_000);
      await flushMicrotasks(20);

      expect(fireSawTaskAction).toBe(false);
      expect(fireSawDeviceLink).toBe(false);
      const afterPause = await storage.get(createdId);
      expect(afterPause?.status).toBe('paused');
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('failed to pause schedule after maxRuns'),
        expect.anything(),
      );
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('schedule webhook run failed'),
        expect.anything(),
      );
    } finally {
      await host.stop();
      await scheduler.stop();
    }
  });

  it('detaches raw Scheduler changed listeners and direct rearmDeferredPrSchedules via runInBackground while restoring caller ALS', async () => {
    const otherPrUrl = 'https://github.com/example/project/pull/101';
    const { storage } = createReplyOriginGuardedStorage();
    let skipNextCheckAt: number | undefined;
    const scheduler = new Scheduler({
      storage,
      runner: {
        fire: vi.fn(async () => ({
          sessionId: '',
          skipped: true,
          ...(skipNextCheckAt !== undefined ? { nextCheckAt: skipNextCheckAt } : {}),
        })),
      },
      runInBackground: (work) =>
        withoutScheduleReplyOrigin(() =>
          runOutsideTaskActionContext(() =>
            runOutsideDeviceLinkInvokeContext(work))),
      clock: { now: () => Date.now() },
      tickIntervalMs: 60_000,
    });

    try {
      await scheduler.start();
      const otherSchedule = await scheduler.create({
        name: 'Other PR',
        prompt: 'Check other PR',
        kind: 'cron',
        cronExpr: '*/5 * * * *',
        timezone: 'UTC',
        recurring: true,
        intervalMs: 5 * 60_000,
        agentKind: 'codex',
        useWorktree: false,
        targetSessionId: 'session-other',
        prTrigger: { url: otherPrUrl, change: 'any' },
        notify: { desktop: false, feishu: false },
      });
      const callerSchedule = await scheduler.create({
        name: 'Caller PR',
        prompt: 'Check caller PR',
        kind: 'cron',
        cronExpr: '*/5 * * * *',
        timezone: 'UTC',
        recurring: true,
        intervalMs: 5 * 60_000,
        agentKind: 'codex',
        useWorktree: false,
        targetSessionId: 'session-caller',
        notify: { desktop: false, feishu: false },
      });

      const deferredAt = Date.now() + 2 * 60 * 60_000;
      skipNextCheckAt = deferredAt;
      await scheduler.runNow(otherSchedule.id, {
        trigger: { kind: 'watch', source: 'pr-status', detail: otherPrUrl },
        deferToCaller: true,
      });
      skipNextCheckAt = undefined;

      const listenerObservations: Array<{ syncOrder: number; taskAction: boolean; deviceLink: boolean }> = [];
      let listenerWrite: Promise<Schedule | null> | undefined;
      let order = 0;
      scheduler.on('changed', (event) => {
        if (event.scheduleId !== callerSchedule.id) return;
        listenerObservations.push({
          syncOrder: ++order,
          taskAction: hasTaskActionAuthorization(),
          deviceLink: isDeviceLinkInvoke(),
        });
        listenerWrite = storage.update(otherSchedule.id, { name: 'Other PR (listener)' });
      });

      const decision = await admitTaskAction(
        { sessionId: 'session-caller', server: 'cindy_scheduler', tool: 'schedule_update', args: {} },
        { key: 'origin-turn', ownerInput: true, delegated: true, assertCurrent: async () => {} },
      );
      if (!decision.ok || !decision.run) throw new Error('expected task action admission');

      await runDeviceLinkInvokeContext({ controllerDeviceId: 'mobile-2', channel: 'maker:schedule:update', controllerPlatform: 'ios' }, async () => {
        await decision.run!(async () => {
          await withScheduleReplyOrigin(
            { targetSessionId: 'session-caller', request: { sessionId: 'session-caller', clientId: 'client-1' } },
            async () => {
              await scheduler.update(callerSchedule.id, {
                targetSessionId: 'session-caller',
                name: 'Caller PR (updated)',
              });
              expect(listenerObservations).toEqual([{ syncOrder: 1, taskAction: false, deviceLink: false }]);
              expect(hasTaskActionAuthorization()).toBe(true);
              expect(isDeviceLinkInvoke()).toBe(true);
              await expect(storage.update(otherSchedule.id, { name: 'forbidden-after-emit' }))
                .rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
              expect(await scheduler.rearmDeferredPrSchedules([otherPrUrl])).toBe(1);
              expect(hasTaskActionAuthorization()).toBe(true);
              expect(isDeviceLinkInvoke()).toBe(true);
            },
          );
        });
      });

      expect((await listenerWrite)?.name).toBe('Other PR (listener)');
      expect((await storage.get(otherSchedule.id))?.nextFireAt).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
    } finally {
      await scheduler.stop();
    }
  });
});
