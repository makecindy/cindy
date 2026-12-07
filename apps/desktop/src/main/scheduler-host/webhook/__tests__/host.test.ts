import { createHmac } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Schedule, Scheduler } from '@cindy/maker-scheduler';
import type { ScheduleWebhookRemoteDeps } from '../remote';

// 测试价值
// - 生产入口与可观察结果：ScheduleWebhookHost 对本机地址的真实 HTTP 投递；断言状态码、监听生命周期和落盘内容。
// - 规则依据：docs/product-rules/schedule-webhook-trigger.md 的本机边界与密钥存储。
// - 现有覆盖缺口：ingress.test.ts 不经过 HTTP、不落盘。
// - 最小失败输入：未开启时访问端口、错误签名、带正文的已签名请求、关闭触发条件。
// - tier：unit，只用回环地址和临时目录。

const dirs = vi.hoisted(() => ({ root: '' }));
const remoteTransport = vi.hoisted(() => ({
  deps: null as ScheduleWebhookRemoteDeps | null,
  syncs: 0,
  healthyUrls: new Set<string>(),
}));

// Only replace the network boundary; admission, queue transactions and disk IO
// below still run through the production Host and ScheduleWebhookQueue.
vi.mock('../remote.js', () => ({
  ScheduleWebhookRemote: class {
    constructor(deps: ScheduleWebhookRemoteDeps) { remoteTransport.deps = deps; }
    async sync() { remoteTransport.syncs += 1; }
    async refresh() {}
    stop() {}
    pause() {}
    problem() { return undefined; }
    canDeliver() { return true; }
    canDeliverGithub() { return true; }
    githubEventsHealthy(url: string) { return remoteTransport.healthyUrls.has(url.toLowerCase()); }
    view() { return { id: 'cloud-endpoint' }; }
  },
}));

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'test',
    encryptString: (value: string) => Buffer.from(`enc:${value}`),
    decryptString: (value: Buffer) => value.toString().replace(/^enc:/, ''),
  },
}));
vi.mock('../../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...parts: string[]) => path.join(dirs.root, ...parts),
}));
vi.mock('../../../plugin-oauth/identityStore.js', () => ({ oauthSecureStorageAvailable: () => true }));

import { admitTaskAction, hasTaskActionAuthorization } from '../../../maker-ipc/taskActionAuthorization.js';
import { ScheduleWebhookHost } from '../index';
import { publishPluginEvent, subscribedEventPluginIds } from '../pluginEvents.js';

class FakeScheduler extends EventEmitter {
  schedules: Schedule[] = [];
  runNow = vi.fn(async (_id: string, opts?: { onRunCreated?: () => Promise<void> }) => {
    await opts?.onRunCreated?.();
    return { runId: 'r1' };
  });
  pause = vi.fn(async (id: string) => {
    this.schedules = this.schedules.map((s) => (s.id === id ? { ...s, status: 'paused' as const } : s));
    this.emit('changed');
    return this.schedules.find((s) => s.id === id)!;
  });
  rearmDeferredPrSchedules = vi.fn(async (_urls?: readonly string[]) => 0);
  async list(filter?: { status?: Schedule['status'] }) {
    return filter?.status ? this.schedules.filter((s) => s.status === filter.status) : this.schedules;
  }
  async get(id: string) { return this.schedules.find((s) => s.id === id) ?? null; }
  getInflightCount() { return 0; }
  change(next: Schedule[]) {
    this.schedules = next;
    this.emit('changed');
  }
}

const withTrigger = { id: 's1', status: 'active', webhookTrigger: { endpointId: 'endpoint-1' } } as Schedule;
const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

function post(url: string, body: string, secret?: string, event = 'issues') {
  return fetch(url, {
    method: 'POST',
    body,
    headers: {
      'x-github-event': event,
      'x-github-delivery': `d-${body.length}`,
      ...(secret ? { 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` } : {}),
    },
  });
}

describe('ScheduleWebhookHost', () => {
  let scheduler: FakeScheduler;
  let host: ScheduleWebhookHost;

  beforeEach(() => {
    dirs.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-schedule-webhook-'));
    remoteTransport.healthyUrls.clear();
    scheduler = new FakeScheduler();
    host = new ScheduleWebhookHost(scheduler as unknown as Scheduler, {}, { local: true });
  });

  afterEach(async () => {
    await host.stop();
    vi.restoreAllMocks();
    remoteTransport.deps = null;
    fs.rmSync(dirs.root, { recursive: true, force: true });
  });

  async function startCloudHost(schedule = withTrigger) {
    scheduler.schedules = [schedule];
    host = new ScheduleWebhookHost(scheduler as unknown as Scheduler, {}, { remote: {
      baseUrl: () => 'https://webhook.example',
      isSignedIn: () => true,
      getAccessToken: async () => 'test-token',
      refreshAccessToken: async () => false,
      fetch: async () => { throw new Error('unexpected network request'); },
      socketOptions: async () => ({}),
      logger: {},
    } });
    await host.start();
    return remoteTransport.deps!.onBatch;
  }

  // PR #9378: queued/ACKed work must survive presentation-only edits. The
  // network alone is replaced; Host refresh and persistent queue are production.
  it('preserves durable App events after equivalent scope reorder and discards a real change', async () => {
    const source = { preset: 'github-app' as const, repositories: ['example/project', 'other/project'] };
    const events = ['issues.opened', 'release.published'];
    const original = { ...withTrigger, webhookTrigger: { ...withTrigger.webhookTrigger!, source, events } };
    await startCloudHost(original);
    const comment = { deliveryId: 'reordered-scope', event: 'issues', action: 'opened', repository: 'example/project', receivedAt: Date.now() };
    await remoteTransport.deps!.onGithubBatch!({ endpointId: 'managed', scheduleId: '__github_pr_watch__',
      events: [comment], omitted: 0 }, () => true);
    const stateFile = path.join(dirs.root, 'schedule-webhooks', 'state.json');
    const before = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    expect(before.endpoints.s1.pending).toEqual([comment]);
    const synced = remoteTransport.syncs;
    scheduler.change([{ ...original, webhookTrigger: { ...original.webhookTrigger,
      source: { ...source, repositories: [...source.repositories].reverse() }, events: [...events].reverse() } }]);
    await vi.waitFor(() => expect(remoteTransport.syncs).toBeGreaterThan(synced));
    const reordered = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    expect(reordered.endpoints.s1?.pending).toEqual([comment]);
    const nextSync = remoteTransport.syncs;
    scheduler.change([{ ...original, webhookTrigger: { ...original.webhookTrigger, events: ['release.published'] } }]);
    await vi.waitFor(() => expect(remoteTransport.syncs).toBeGreaterThan(nextSync));
    expect(JSON.parse(fs.readFileSync(stateFile, 'utf8')).endpoints.s1).toBeUndefined();
  });

  // PR #8470 / discussion_r4488736908, unit: scheduler reconciliation can lag
  // behind a saved filter edit; existing HTTP tests did not exercise cloud admission.
  it.each([
    { oldEvents: ['issues'], newEvents: ['pull_request'], event: 'issues', admitted: false },
    { oldEvents: ['issues'], newEvents: ['pull_request'], event: 'pull_request', admitted: true },
  ])('applies the latest saved filter before remote admission: $event', async ({ oldEvents, newEvents, event, admitted }) => {
    const onBatch = await startCloudHost({ ...withTrigger, webhookTrigger: { ...withTrigger.webhookTrigger!, events: oldEvents } });
    // Deliberately leave byEndpoint stale while the scheduler already has the edit.
    scheduler.schedules = [{ ...withTrigger, webhookTrigger: { ...withTrigger.webhookTrigger!, events: newEvents } }];
    await onBatch({ endpointId: 'cloud-endpoint', scheduleId: 's1', events: [{ deliveryId: 'changed-filter', event, receivedAt: Date.now() }], omitted: 0 });
    const saved = JSON.parse(fs.readFileSync(path.join(dirs.root, 'schedule-webhooks', 'state.json'), 'utf8'));
    expect(saved.endpoints.s1.pending).toHaveLength(admitted ? 1 : 0);
    expect(saved.endpoints.s1.received).toBe(admitted ? 1 : 0);
  });

  // PR #8470 / discussion_r4488736912, unit: fail the write containing omitted
  // counts, then redeliver twice. Details/receipts alone must not commit first.
  it('persists remote details and omitted count together across failed save and redelivery', async () => {
    const onBatch = await startCloudHost();
    const stateFile = path.join(dirs.root, 'schedule-webhooks', 'state.json');
    const rename = fs.renameSync;
    let failCountWrite = true;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === stateFile && failCountWrite && JSON.parse(fs.readFileSync(from, 'utf8')).endpoints.s1?.omitted === 3) {
        failCountWrite = false;
        throw new Error('disk full');
      }
      return rename(from, to);
    });
    const batch = { endpointId: 'cloud-endpoint', scheduleId: 's1', events: [{ deliveryId: 'retry-count', event: 'issues', receivedAt: Date.now() }], omitted: 3 };
    await expect(onBatch(batch)).rejects.toThrow('disk full');
    await onBatch(batch);
    await onBatch(batch);
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    expect(saved.endpoints.s1.pending).toHaveLength(1);
    expect(saved.endpoints.s1.omitted).toBe(3);
    expect(saved.endpoints.s1.receipts).toHaveProperty('retry-count');
  });

  it('listens on loopback only while a schedule has the trigger', async () => {
    await host.start();
    expect(host.status({ ...withTrigger })?.url).toBeUndefined();
    scheduler.change([withTrigger]);
    await flush();
    const { url } = host.status(withTrigger)!;
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/schedule-webhook\/endpoint-1$/);
    scheduler.change([]);
    await flush();
    await expect(post(url!, '{}')).rejects.toThrow();
  });

  it('accepts only signed deliveries, and stores neither the body nor the secret in plain text', async () => {
    scheduler.schedules = [withTrigger];
    await host.start();
    const url = host.status(withTrigger)!.url!;
    expect((await post(url, '{}')).status).toBe(401);

    const secret = (await host.setSecret(withTrigger)).secret!;
    expect(host.status(withTrigger)?.hasSecret).toBe(true);
    expect((await post(url, '{}', 'wrong-secret')).status).toBe(401);
    expect((await post(`${url}-other`, '{}', secret)).status).toBe(404);

    const body = JSON.stringify({ action: 'opened', issue: { number: 1, title: 'private-issue-title' } });
    expect((await post(url, body, secret)).status).toBe(202);
    expect((await post(url, body, secret)).status).toBe(200);

    const onDisk = [
      fs.readFileSync(path.join(dirs.root, 'schedule-webhooks', 'state.json'), 'utf8'),
      fs.readFileSync(path.join(dirs.root, 'schedule-webhooks', 'secrets', 'endpoint-1.enc'), 'utf8'),
    ].join('\n');
    expect(onDisk).not.toContain('private-issue-title');
    expect(onDisk).not.toContain(secret);
  });

  it('still reads a stored secret after restart, without it being issued again', async () => {
    scheduler.schedules = [withTrigger];
    await host.start();
    const secret = (await host.setSecret(withTrigger)).secret!;
    await host.stop();
    host = new ScheduleWebhookHost(scheduler as unknown as Scheduler, {}, { local: true });
    await host.start();
    expect((await post(host.status(withTrigger)!.url!, '{}', secret)).status).toBe(202);
  });

  it('revokes the old address and secret when the trigger is turned off', async () => {
    scheduler.schedules = [withTrigger];
    await host.start();
    const secret = (await host.setSecret(withTrigger)).secret!;
    const other = { ...withTrigger, id: 's2', webhookTrigger: { endpointId: 'endpoint-2' } } as Schedule;
    scheduler.change([{ ...withTrigger, webhookTrigger: undefined }, other]);
    await flush();
    expect(fs.existsSync(path.join(dirs.root, 'schedule-webhooks', 'secrets', 'endpoint-1.enc'))).toBe(false);
    const url = host.status(other)!.url!.replace('endpoint-2', 'endpoint-1');
    expect((await post(url, '{}', secret)).status).toBe(404);
  });

  it('does not leave a port open when the account switches during startup', async () => {
    scheduler.schedules = [withTrigger];
    const starting = host.start();
    await host.stop();
    await starting;
    expect(host.status(withTrigger)?.url).toBeUndefined();
  });

  it('stops accepting after an account switch', async () => {
    scheduler.schedules = [withTrigger];
    await host.start();
    const url = host.status(withTrigger)!.url!;
    await host.stop();
    await expect(post(url, '{}')).rejects.toThrow();
  });

  // PR #8470 / discussion_r4488657809, unit: the existing stop tests only
  // checked the listener. An accepted request can still be awaiting get() when
  // the owner switches; its delayed queue save must not overwrite the new owner.
  it('keeps an in-flight delivery in its original owner directory after stop', async () => {
    const originalRoot = dirs.root;
    const nextRoot = path.join(originalRoot, 'next-owner');
    const nextState = path.join(nextRoot, 'schedule-webhooks', 'state.json');
    const untouched = JSON.stringify({ endpoints: { other: { received: 17 } } });
    fs.mkdirSync(path.dirname(nextState), { recursive: true });
    fs.writeFileSync(nextState, untouched);
    scheduler.schedules = [withTrigger];
    await host.start();
    const url = host.status(withTrigger)!.url!;
    const secret = (await host.setSecret(withTrigger)).secret!;
    let entered!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    const resume = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(scheduler, 'get').mockImplementationOnce(async () => {
      entered();
      await resume;
      return withTrigger;
    });
    // stop closes the HTTP connection, but not the already accepted queue work.
    const delivery = post(url, '{}', secret).catch(() => null);
    try {
      await waiting;
      await host.stop();
      dirs.root = nextRoot;
      release();
      await vi.waitFor(() => expect(host.status(withTrigger)?.received).toBe(1));
      expect(fs.readFileSync(nextState, 'utf8')).toBe(untouched);
      const saved = JSON.parse(fs.readFileSync(path.join(originalRoot, 'schedule-webhooks', 'state.json'), 'utf8'));
      expect(saved.endpoints.s1.pending).toEqual([expect.objectContaining({ deliveryId: 'd-2', event: 'issues' })]);
      expect(saved.endpoints.s1.receipts).toHaveProperty('d-2');
      expect(scheduler.runNow).not.toHaveBeenCalled();
    } finally {
      release();
      dirs.root = originalRoot;
      await delivery;
    }
  });

  // docs/product-rules/plugin-event-triggers.md: plugin events need no Cindy account, server
  // endpoint or secret. Production Host + queue; only the network transport is faked, signed out.
  it('runs plugin events for the automations that chose them without an account or address', async () => {
    const stateDir = path.join(dirs.root, 'schedule-webhooks');
    fs.mkdirSync(stateDir, { recursive: true });
    // An old firstPendingAt makes the accepted event arm a zero-delay run.
    fs.writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify({ endpoints: { s1: {
      endpointId: 'plugin-endpoint', pending: [], omitted: 0, firstPendingAt: Date.now() - 60_000, received: 0, ignored: 0, receipts: {},
    } } }));
    const chosen = { id: 's1', status: 'active', webhookTrigger: { endpointId: 'plugin-endpoint',
      source: { preset: 'plugin', sources: [{ plugin: 'public/chat', events: ['message.received'] }] } } } as Schedule;
    const notSelf = { id: 's3', status: 'active', webhookTrigger: { endpointId: 'not-self-endpoint',
      source: { preset: 'plugin', sources: [{ plugin: 'public/chat', events: ['message.received'],
        filters: [{ field: 'fromSelf', operator: 'not-equals', value: 'true' }] }] } } } as Schedule;
    scheduler.schedules = [chosen, notSelf, { ...withTrigger, id: 's2', webhookTrigger: { endpointId: 'endpoint-2' } } as Schedule];
    host = new ScheduleWebhookHost(scheduler as unknown as Scheduler, {}, { remote: {
      baseUrl: () => 'https://webhook.example',
      isSignedIn: () => false,
      getAccessToken: async () => null,
      refreshAccessToken: async () => false,
      fetch: async () => { throw new Error('unexpected network request'); },
      socketOptions: async () => ({}),
      logger: {},
    } });
    await host.start();
    expect([...subscribedEventPluginIds()]).toEqual(['public/chat']);
    expect(host.status(chosen)).toMatchObject({ receiver: 'signed-out', hasSecret: true, plugins: [{ plugin: 'public/chat' }] });
    const pad = 'x'.repeat(1_000);
    const tail = 'x'.repeat(990);
    const message = {
      id: 'm1',
      type: 'message.received',
      occurredAt: 1,
      data: { p1: pad, p2: pad, p3: pad, p4: tail, chatId: 'c1', fromSelf: true },
    };
    // Even after 4,000 chars of earlier fields, `notSelf` sees `fromSelf: true` and stays filtered (`accepted: 1`, only `s1`).
    expect(await publishPluginEvent('public/chat', message)).toEqual({ accepted: 1, duplicate: false });
    expect(await publishPluginEvent('public/chat', message)).toEqual({ accepted: 0, duplicate: true });
    expect(await publishPluginEvent('public/mail', { ...message, id: 'm2' })).toEqual({ accepted: 0, duplicate: false });
    await vi.waitFor(() => expect(scheduler.runNow).toHaveBeenCalledTimes(1));
    const [id, options] = (scheduler.runNow.mock.calls as unknown as Array<[string, { webhook: { events: Array<{ fields?: Record<string, unknown>; omittedFields?: string[] }> } }]>)[0]!;
    expect(id).toBe('s1');
    expect(options.webhook.events[0]!.omittedFields).toEqual(['chatId', 'fromSelf']);
    await expect(host.setSecret(chosen)).rejects.toThrow('PLUGIN_EVENT_SOURCE');
    // Account switch: the previous owner's late stop must not detach its successor.
    const previous = host;
    host = new ScheduleWebhookHost(scheduler as unknown as Scheduler, {}, { local: true });
    await host.start();
    await previous.stop();
    expect([...subscribedEventPluginIds()]).toEqual(['public/chat']);
    expect(await publishPluginEvent('public/chat', { ...message, id: 'm3' })).toEqual({ accepted: 1, duplicate: false });
    await host.stop();
    expect(subscribedEventPluginIds().size).toBe(0);
    expect(await publishPluginEvent('public/chat', { ...message, id: 'm4' })).toEqual({ accepted: 0, duplicate: false });
  });

  // #11370: a webhook frame is an independent trigger. The receiver socket is opened
  // inside the tool call that created the schedule, and that call's authorization
  // context stays on the socket. An idle target then fails enqueue with
  // TASK_ACTION_AUTHORIZATION_EXPIRED. Cron and manual run-now have no such store.
  it('fires a webhook without the tool-call authorization that opened the receiver', async () => {
    const stateDir = path.join(dirs.root, 'schedule-webhooks');
    fs.mkdirSync(stateDir, { recursive: true });
    // Pending is empty, so startup does not arm. firstPendingAt is already older
    // than the debounce, so the frame accepted below arms a zero-delay timer.
    fs.writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify({
      endpoints: {
        s1: {
          endpointId: 'endpoint-1',
          pending: [],
          omitted: 0,
          firstPendingAt: Date.now() - 60_000,
          received: 0,
          ignored: 0,
          receipts: {},
        },
      },
    }));
    let inherited: boolean | undefined;
    scheduler.runNow = vi.fn(async () => {
      inherited = hasTaskActionAuthorization();
      return { runId: 'r1' };
    });
    const onBatch = await startCloudHost();
    let timerSawStore: boolean | undefined;
    const decision = await admitTaskAction(
      { sessionId: 'creator', server: 'cindy_scheduler', tool: 'schedule_create', args: {} },
      { key: 'mid-turn', ownerInput: true, delegated: true, assertCurrent: async () => {} },
    );
    if (!decision.ok || !decision.run) throw new Error('expected the creating tool call to be admitted');
    await decision.run(async () => {
      setTimeout(() => { timerSawStore = hasTaskActionAuthorization(); }, 0);
      await onBatch({
        endpointId: 'cloud-endpoint',
        scheduleId: 's1',
        events: [{ deliveryId: 'wh-11370', event: 'issues', receivedAt: Date.now() }],
        omitted: 0,
      });
    });
    // The timer proves the store really does cross the queue delay. If it did not,
    // this test could not tell a correct exit from a context that was never inherited.
    await vi.waitFor(() => expect(timerSawStore).toBe(true));
    await vi.waitFor(() => expect(scheduler.runNow).toHaveBeenCalledTimes(1));
    expect(inherited).toBe(false);
  });

  // docs/product-rules/plugin-event-triggers.md (2026-11-30): hitting webhookTrigger.maxRuns
  // auto-pauses the schedule, drops plugin subscriptions while preserving dispatched/maxRuns in
  // webhookStatus, and resets the counter when resumed so the user can continue for another batch.
  it('auto-pauses a plugin-event schedule at maxRuns, preserves status counters, and resets on resume', async () => {
    const stateDir = path.join(dirs.root, 'schedule-webhooks');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify({
      endpoints: {
        s1: {
          endpointId: 'plugin-max-runs',
          pending: [],
          omitted: 0,
          firstPendingAt: Date.now() - 60_000,
          received: 0,
          ignored: 0,
          receipts: {},
        },
      },
    }));
    const limited = {
      id: 's1',
      status: 'active',
      webhookTrigger: {
        endpointId: 'plugin-max-runs',
        maxRuns: 1,
        source: { preset: 'plugin', sources: [{ plugin: 'xd/xd-feishu', events: ['message.received'] }] },
      },
    } as Schedule;
    scheduler.schedules = [limited];
    await host.start();
    expect([...subscribedEventPluginIds()]).toEqual(['xd/xd-feishu']);

    expect(await publishPluginEvent('xd/xd-feishu', {
      id: 'msg-1',
      type: 'message.received',
      occurredAt: Date.now(),
      data: { chatId: 'oc_1' },
    })).toEqual({ accepted: 1, duplicate: false });

    await vi.waitFor(() => expect(scheduler.pause).toHaveBeenCalledWith('s1'));
    await vi.waitFor(() => expect(subscribedEventPluginIds().size).toBe(0));
    expect(host.status(scheduler.schedules[0]!)).toMatchObject({
      dispatched: 1,
      maxRuns: 1,
      limitReachedAt: expect.any(Number),
    });

    // Resuming resets the counter and restores plugin subscription.
    scheduler.change([{ ...limited, status: 'active' }]);
    await vi.waitFor(() => expect([...subscribedEventPluginIds()]).toEqual(['xd/xd-feishu']));
    expect(host.status(scheduler.schedules[0]!)).toMatchObject({ dispatched: 0, maxRuns: 1 });
    expect(host.status(scheduler.schedules[0]!)?.limitReachedAt).toBeUndefined();
  });

  // PR #14096 review r4736488945 (unit): host refresh calls resetDispatched when maxRuns
  // changes while the final run is executing. The late completion must not pause the schedule.
  it('does not auto-pause when maxRuns is raised while the final run is still running', async () => {
    const stateDir = path.join(dirs.root, 'schedule-webhooks');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify({
      endpoints: {
        s1: {
          endpointId: 'plugin-max-runs-live',
          pending: [],
          omitted: 0,
          firstPendingAt: Date.now() - 60_000,
          received: 0,
          ignored: 0,
          receipts: {},
        },
      },
    }));
    const limited = {
      id: 's1',
      status: 'active',
      webhookTrigger: {
        endpointId: 'plugin-max-runs-live',
        maxRuns: 1,
        source: { preset: 'plugin', sources: [{ plugin: 'xd/xd-feishu', events: ['message.received'] }] },
      },
    } as Schedule;
    let entered!: () => void;
    let finishRun!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const running = new Promise<void>((resolve) => { finishRun = resolve; });
    scheduler.runNow.mockImplementationOnce(async (_id, opts) => {
      await opts?.onRunCreated?.();
      entered();
      await running;
      return { runId: 'r1' };
    });
    scheduler.schedules = [limited];
    await host.start();

    expect(await publishPluginEvent('xd/xd-feishu', {
      id: 'msg-live-1',
      type: 'message.received',
      occurredAt: Date.now(),
      data: { chatId: 'oc_1' },
    })).toEqual({ accepted: 1, duplicate: false });
    await started;

    // Raise maxRuns before the final run finishes.
    scheduler.change([{
      ...limited,
      webhookTrigger: { ...limited.webhookTrigger!, maxRuns: 5 },
    }]);
    finishRun();
    await flush();

    expect(scheduler.pause).not.toHaveBeenCalled();
    expect(scheduler.schedules[0]?.status).toBe('active');
    expect(host.status(scheduler.schedules[0]!)).toMatchObject({ dispatched: 0, maxRuns: 5 });
    expect(host.status(scheduler.schedules[0]!)?.limitReachedAt).toBeUndefined();
  });

  it.each(['notified', 'silent', 'unverified'] as const)('rearms deferred PR schedules on %s webhook health loss', async (mode) => {
    const prUrl = 'https://github.com/example/project/pull/42';
    scheduler.schedules = [{
      id: 'pr-follow-42',
      name: 'Follow PR #42',
      status: 'active',
      recurring: true,
      manual: false,
      prTrigger: { url: prUrl, change: 'any' },
    } as Schedule];
    await host.stop();
    host = new ScheduleWebhookHost(scheduler as unknown as Scheduler, {}, {
      remote: {
        baseUrl: () => 'https://example.invalid',
        isSignedIn: () => true,
        getAccessToken: async () => 'token',
        refreshAccessToken: async () => false,
        fetch: vi.fn(),
        socketOptions: async () => ({}),
        logger: {},
      },
    });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      await host.start();
      expect(host.githubEventsHealthy(prUrl)).toBe(false);
      if (mode !== 'unverified') {
        remoteTransport.healthyUrls.add(prUrl.toLowerCase());
        remoteTransport.deps?.onChanged?.();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(host.githubEventsHealthy(prUrl)).toBe(true);
      }
      expect(scheduler.rearmDeferredPrSchedules).not.toHaveBeenCalled();
      remoteTransport.healthyUrls.clear();
      if (mode === 'notified') remoteTransport.deps?.onChanged?.();
      else await vi.advanceTimersByTimeAsync(30_000);
      expect(scheduler.rearmDeferredPrSchedules).toHaveBeenCalledExactlyOnceWith([prUrl.toLowerCase()]);
      await host.stop();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(scheduler.rearmDeferredPrSchedules).toHaveBeenCalledTimes(1);
    } finally {
      await host.stop();
      vi.useRealTimers();
    }
  });
});
