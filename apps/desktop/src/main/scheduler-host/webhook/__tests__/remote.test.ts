import { EventEmitter, once } from 'node:events';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scheduleWebhookPreset, type Schedule, type Scheduler, type ScheduleWebhookSource } from '@cindy/maker-scheduler';
import { WebSocketServer, type WebSocket } from 'ws';

// 测试价值
// - 生产入口与可观察结果：ScheduleWebhookHost 经真实 HTTP 与 WebSocket 连到合同相同的假服务器；
//   断言它发出的请求、ack 时机和任务收到的事件。
// - 规则依据：docs/product-rules/schedule-webhook-trigger.md 的账号要求，cindy-server docs/webhook-server.md。
// - 现有覆盖缺口：host.test.ts 只覆盖开发版的本机入口，服务器通道是新代码。
// - 最小失败输入：未登录、落盘失败、token 到期、账号封停、地址数超限、重发批次。
// - tier：unit，只用回环地址和临时目录。

const dirs = vi.hoisted(() => ({ root: '' }));

vi.mock('electron', () => ({
  safeStorage: { isEncryptionAvailable: () => true, encryptString: Buffer.from, decryptString: String },
}));
vi.mock('../../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...parts: string[]) => path.join(dirs.root, ...parts),
}));
vi.mock('../../../plugin-oauth/identityStore.js', () => ({ oauthSecureStorageAvailable: () => true }));

import { ScheduleWebhookHost } from '../index';
import { ScheduleWebhookRemote } from '../remote';
import { beginGithubConnect } from '../githubConnect';
import { matchingGithubPrs, type GithubPrRefresh } from '../github';

class FakeScheduler extends EventEmitter {
  schedules: Schedule[] = [];
  runNow = vi.fn<(id?: string, opts?: { onRunCreated?: () => Promise<void> }) => Promise<{ runId: string }>>(async () => ({ runId: 'r1' }));
  async list() { return this.schedules; }
  async get(id: string) { return this.schedules.find((s) => s.id === id) ?? null; }
  getInflightCount() { return 0; }
}

const schedule = (id: string, events?: string[], source?: ScheduleWebhookSource) =>
  ({
    id,
    name: id,
    status: 'active',
    webhookTrigger: { endpointId: `local-${id}`, ...(events ? { events } : {}), ...(source ? { source } : {}) },
  }) as Schedule;

const GITHUB_FORMAT = scheduleWebhookPreset('github')!.format;

interface FakeEndpoint {
  id: string;
  url: string;
  scheduleId: string;
  events: string[];
  format: unknown;
  hasSecret: boolean;
  /** 只在假服务器里记录，用来断言客户端提交了什么。 */
  secret?: string;
  status: 'active' | 'suspended';
  lastReceivedAt: string | null;
}

/** 与 webhook-server 合同相同的最小实现。 */
class FakeServer {
  github: { available: boolean; login: string; endpointId: string; repositories: string[]; unavailable?: string[];
    installUrl?: string; userAuthorization?: boolean; prSubscriptions?: boolean; dailyQuotaExempt?: boolean; automationSubscriptions?: boolean; deliveryHealthy?: boolean } | null = null;
  githubAllowedRepositories: string[] | undefined;
  githubConnect: { state: string; redirectUri: string } | undefined;
  githubGrant: unknown;
  githubCompleteBody: Record<string, unknown> | undefined;
  githubUnavailable = false;
  githubSubscriptionBodies: Record<string, unknown>[] = [];
  readonly releases = new Map<string, string>();
  accountManagement = false;
  readonly requests: string[] = [];
  readonly endpoints = new Map<string, FakeEndpoint>();
  readonly frames: Record<string, unknown>[] = [];
  readonly sockets: WebSocket[] = [];
  private readonly frameWaiters: Array<{
    predicate: (frame: Record<string, unknown>) => boolean;
    resolve: () => void;
  }> = [];
  upgrades = 0;
  rejectUpgrades = 0;
  endpointLimit = Infinity;
  suspended = false;
  unavailable = false;
  rateLimit: { retryAfter?: string; date?: string; routes?: string[] } | null = null;
  failRoutes = new Map<string, number>();
  rejectDeletes = false;
  rejectUpsert = false;
  dropNextUpsertResponse = false;
  private readonly created = new Map<string, number>();
  validToken = 'token-1';
  private readonly http: Server;
  private readonly wss = new WebSocketServer({ noServer: true });

  constructor() {
    this.http = createServer((req, res) => this.handle(req, res));
    this.http.on('upgrade', (req, socket, head) => {
      this.upgrades += 1;
      if (this.rejectUpgrades > 0 || req.headers.authorization !== `Bearer ${this.validToken}`) {
        this.rejectUpgrades = Math.max(this.rejectUpgrades - 1, 0);
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.sockets.push(ws);
        ws.on('message', (raw) => {
          const frame = JSON.parse(String(raw)) as Record<string, unknown>;
          this.frames.push(frame);
          for (let i = this.frameWaiters.length - 1; i >= 0; i -= 1) {
            if (this.frameWaiters[i]!.predicate(frame)) {
              const [waiter] = this.frameWaiters.splice(i, 1);
              waiter!.resolve();
            }
          }
        });
        ws.send(JSON.stringify({ type: 'welcome', version: 1 }));
      });
    });
  }

  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.http.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.http.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    for (const socket of this.wss.clients) socket.terminate();
    this.http.closeAllConnections();
    await new Promise((resolve) => this.http.close(resolve));
  }

  push(batch: Record<string, unknown>): void {
    this.sockets.at(-1)?.send(JSON.stringify({ type: 'events', ...batch }));
  }

  waitForAck(batchId: string): Promise<void> {
    if (this.frames.some((frame) => frame.type === 'ack' && frame.batchId === batchId)) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.frameWaiters.push({
        predicate: (frame) => frame.type === 'ack' && frame.batchId === batchId,
        resolve,
      });
    });
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const route = `${req.method} ${req.url}`;
      this.requests.push(route);
      const reply = (status: number, body?: unknown, extraHeaders?: Record<string, string>) => {
        res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders }).end(body === undefined ? undefined : JSON.stringify(body));
      };
      if (req.headers.authorization !== `Bearer ${this.validToken}`) return reply(401, { error: { code: 'UNAUTHORIZED' } });
      if (this.rateLimit && (!this.rateLimit.routes || this.rateLimit.routes.includes(route))) {
        return reply(429, { error: { code: 'RATE_LIMITED' } }, {
          ...(this.rateLimit.retryAfter !== undefined ? { 'retry-after': this.rateLimit.retryAfter } : {}),
          ...(this.rateLimit.date !== undefined ? { date: this.rateLimit.date } : {}),
        });
      }
      const routeFailure = this.failRoutes.get(route);
      if (routeFailure !== undefined) return reply(routeFailure);
      if (this.unavailable) return reply(503);
      if (this.suspended) return reply(403, { error: { code: 'WEBHOOK_ACCOUNT_SUSPENDED' } });
      const upsert = route.match(/^PUT \/api\/v1\/endpoints\/by-schedule\/(.+)$/);
      const secret = route.match(/^PUT \/api\/v1\/endpoints\/(.+)\/secret$/);
      const rotate = route.match(/^POST \/api\/v1\/endpoints\/(.+)\/rotate$/);
      const body = () => JSON.parse(Buffer.concat(chunks).toString() || '{}') as Record<string, unknown>;
      const byId = (id: string) => [...this.endpoints.values()].find((row) => row.id === id);
      const remove = route.match(/^DELETE \/api\/v1\/endpoints\/(.+)$/);
      if (this.accountManagement) {
        if (route === 'GET /api/v1/account/endpoints') return reply(200, { limit: 10, used: this.endpoints.size, endpoints: [...this.endpoints.values()] });
        if (route === 'GET /api/v1/endpoints/released') return reply(200, { released: [...this.releases].map(([scheduleId, releaseId]) => ({ scheduleId, releaseId })) });
        const release = route.match(/^DELETE \/api\/v1\/account\/endpoints\/(.+)$/);
        if (release) {
          const endpoint = byId(release[1]);
          if (endpoint) { this.endpoints.delete(endpoint.scheduleId); this.releases.set(endpoint.scheduleId, 'release-1'); }
          return reply(204);
        }
        const restore = route.match(/^POST \/api\/v1\/endpoints\/by-schedule\/(.+)\/restore$/);
        if (restore) {
          const scheduleId = restore[1];
          if (body().releaseId !== this.releases.get(scheduleId)) return reply(409, { error: { code: 'WEBHOOK_ENDPOINT_RELEASED' } });
          this.releases.delete(scheduleId);
          const endpoint: FakeEndpoint = { id: 'whk_restored', url: 'https://webhook.test/hooks/whk_restored', scheduleId,
            events: body().events as string[], format: body().format, hasSecret: false, status: 'active', lastReceivedAt: null };
          this.endpoints.set(scheduleId, endpoint);
          return reply(201, endpoint);
        }
      }
      if (this.github && route === 'GET /api/v1/github') return reply(this.githubUnavailable ? 500 : 200, this.githubUnavailable ? {} : this.github);
      if (this.github && route === 'POST /api/v1/github/connect') {
        this.githubConnect = body() as { state: string; redirectUri: string };
        return reply(200, { url: `https://github.com/login/oauth/authorize?state=${this.githubConnect.state}&code_challenge_method=S256` });
      }
      if (this.github && route === 'POST /api/v1/github/connect/complete') {
        this.githubCompleteBody = body();
        return reply(200, { url: this.github.installUrl, ...(this.githubCompleteBody.includeUserToken ? { grant: this.githubGrant } : {}) });
      }
      if (this.github && route === 'PUT /api/v1/github/repositories') {
        this.githubSubscriptionBodies.push(body());
        const requested = body().repositories as string[];
        const accepted = requested.filter(repo => !this.githubAllowedRepositories || this.githubAllowedRepositories.includes(repo));
        this.github.repositories = accepted;
        this.github.unavailable = requested.filter(repo => !accepted.includes(repo));
        return reply(200, this.github);
      }
      if (route === 'GET /api/v1/endpoints') return reply(200, { endpoints: [...this.endpoints.values()] });
      if (upsert?.[1]) {
        const scheduleId = upsert[1];
        if (this.releases.has(scheduleId)) return reply(409, { error: { code: 'WEBHOOK_ENDPOINT_RELEASED' } });
        const { events, format } = body() as { events: string[]; format: unknown };
        if (this.rejectUpsert) return reply(400, { error: { code: 'BAD_REQUEST' } });
        const existing = this.endpoints.get(scheduleId);
        if (!existing && this.endpoints.size >= this.endpointLimit) return reply(409, { error: { code: 'WEBHOOK_ENDPOINT_LIMIT' } });
        const serial = this.created.get(scheduleId) ?? 0;
        const id = `whk-${scheduleId}${serial ? `-${serial}` : ''}`;
        const endpoint = existing ?? {
          id,
          url: `https://webhook.test/hooks/${id}`,
          scheduleId,
          events,
          format,
          hasSecret: false,
          status: 'active' as const,
          lastReceivedAt: null,
        };
        endpoint.events = events;
        endpoint.format = format;
        this.endpoints.set(scheduleId, endpoint);
        if (!existing) this.created.set(scheduleId, serial + 1);
        if (this.dropNextUpsertResponse) {
          this.dropNextUpsertResponse = false;
          res.destroy();
          return;
        }
        return reply(existing ? 200 : 201, endpoint);
      }
      if (secret?.[1]) {
        const endpoint = byId(secret[1]);
        if (!endpoint) return reply(404, { error: { code: 'NOT_FOUND' } });
        endpoint.secret = body().secret as string;
        endpoint.hasSecret = true;
        return reply(200, endpoint);
      }
      if (rotate?.[1]) {
        const endpoint = byId(rotate[1]);
        if (!endpoint) return reply(404, { error: { code: 'NOT_FOUND' } });
        endpoint.id = `${endpoint.id}-r`;
        endpoint.url = `https://webhook.test/hooks/${endpoint.id}`;
        return reply(200, endpoint);
      }
      if (remove) {
        if (this.rejectDeletes) return reply(503);
        for (const [key, row] of this.endpoints) if (row.id === remove[1]) this.endpoints.delete(key);
        return reply(204);
      }
      return reply(404, { error: { code: 'NOT_FOUND' } });
    });
  }
}

const event = (deliveryId: string, name = 'pull_request') => ({ deliveryId, event: name, receivedAt: 1 });

// Unit: late reads and queued mutations must remain bound to the original account.
// This race is not exercised by the ordinary connected-server lifecycle tests.
it('换账号后拒绝迟到清单和未发送的旧释放操作', async () => {
  let finish!: (response: Response) => void;
  const request = vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; }));
  const remote = new ScheduleWebhookRemote({ baseUrl: () => 'https://webhook.test',
    getAccessToken: async () => 'test-token', refreshAccessToken: async () => false,
    fetch: request, socketOptions: async () => ({}), onBatch: async () => {}, logger: {} });
  const read = remote.accountOverview();
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  const release = remote.releaseEndpoint('whk_old');
  const rejectedRelease = expect(release).rejects.toThrow('WEBHOOK_ACCOUNT_CHANGED');
  const rejectedRead = expect(read).rejects.toThrow('WEBHOOK_ACCOUNT_CHANGED');
  remote.pause();
  finish(new Response(JSON.stringify({ used: 1, limit: 10, endpoints: [] })));
  await rejectedRead;
  await rejectedRelease;
  expect(request).toHaveBeenCalledOnce();
});

describe('ScheduleWebhookHost 服务器通道', () => {
  let scheduler: FakeScheduler;
  let server: FakeServer;
  let host: ScheduleWebhookHost;
  let signedIn: boolean;
  let token: string;
  let serverUrl: string;
  const batchWarning = vi.fn();
  let refresh: ReturnType<typeof vi.fn<() => Promise<boolean>>>;

  async function start(
    schedules: Schedule[],
    baseUrlOverride?: string,
    onQuotaExhausted?: (quota: { limit: number; resetAt: number }) => void,
  ): Promise<void> {
    scheduler.schedules = schedules;
    const baseUrl = baseUrlOverride ?? (await server.listen());
    serverUrl = baseUrl;
    host = new ScheduleWebhookHost(scheduler as unknown as Scheduler, { warn: batchWarning }, {
      ...(onQuotaExhausted ? { onQuotaExhausted } : {}),
      remote: {
        isSignedIn: () => signedIn,
        baseUrl: () => baseUrl,
        getAccessToken: async () => (signedIn ? token : null),
        refreshAccessToken: refresh,
        fetch,
        socketOptions: async () => ({}),
        logger: { warn: batchWarning },
      },
    });
    await host.start();
  }

  beforeEach(() => {
    dirs.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-schedule-webhook-remote-'));
    scheduler = new FakeScheduler();
    server = new FakeServer();
    signedIn = true;
    token = 'token-1';
    refresh = vi.fn(async () => true);
  });

  afterEach(async () => {
    await host.stop();
    await server.close();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  });

  // Real HTTP/WS and durable Host queue: repository selection, event filtering, dedup,
  // task invocation and pause use the same path as ordinary automatic tasks.
  it('runs a selected repository automation from App events without creating a task Webhook address', async () => {
    server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [],
      prSubscriptions: true, dailyQuotaExempt: true, automationSubscriptions: true };
    const task = { ...schedule('app-script', ['issue_comment.created'], { preset: 'github-app', repositories: ['example/project'] }),
      executionMode: 'script', scriptConfig: { command: 'node report.mjs', capabilities: [] } } as Schedule;
    await start([task]);
    await vi.waitFor(() => expect(host.status(task)?.connected).toBe(true));
    expect(server.githubSubscriptionBodies.at(-1)).toEqual({ repositories: ['example/project'], pullRequests: [], repositorySubscriptions: ['example/project'] });
    expect(server.endpoints.size).toBe(0);
    await expect(host.setSecret(task)).rejects.toThrow('GITHUB_APP_MANAGED_CONNECTION');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const comment = { deliveryId: 'app-comment', event: 'issue_comment', action: 'created', repository: 'example/project', number: 10, receivedAt: Date.now() };
      const batch = { batchId: 'app-batch', endpointId: 'whk-github', scheduleId: '__github_pr_watch__', omitted: 0,
        events: [comment, { ...comment, deliveryId: 'other', repository: 'private/other' },
          { ...comment, deliveryId: 'ci', event: 'check_run', action: 'completed' }] };
      server.push(batch);
      await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'app-batch' }));
      expect(host.status(task)?.received).toBe(1);
      server.push({ ...batch, batchId: 'duplicate-batch' });
      await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'duplicate-batch' }));
      expect(host.status(task)?.received).toBe(1);
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.waitFor(() => expect(scheduler.runNow).toHaveBeenCalledTimes(1));
      expect(scheduler.runNow.mock.calls[0]).toEqual(['app-script', expect.objectContaining({
        webhook: { events: [comment], omitted: 0 }, onRunCreated: expect.any(Function),
      })]);
      scheduler.schedules = [{ ...task, status: 'paused' }];
      scheduler.emit('changed');
      await vi.waitFor(() => expect(server.githubSubscriptionBodies.at(-1)?.repositorySubscriptions).toEqual([]));
      server.push({ ...batch, batchId: 'paused-batch', events: [{ ...comment, deliveryId: 'paused-comment' }] });
      await vi.advanceTimersByTimeAsync(300_000);
      expect(scheduler.runNow).toHaveBeenCalledTimes(1);
    } finally { await host.stop(); vi.clearAllTimers(); vi.useRealTimers(); }
  });

  // PR #9378: a transient status failure cannot ACK an automation event
  // that was never persisted. Real Host + HTTP/WS + disk queue, unit tier.
  it('retries App automation batches after a transient status failure without ACKing lost events', async () => {
    server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [], automationSubscriptions: true };
    const task = schedule('app-retry', ['issue_comment.created'], { preset: 'github-app', repositories: ['example/project'] });
    await start([task]);
    await vi.waitFor(() => expect(host.status(task)?.connected).toBe(true));
    server.githubUnavailable = true;
    await expect(host.githubStatus()).rejects.toThrow();
    batchWarning.mockClear();
    const batch = { batchId: 'retry-app', endpointId: 'whk-github', scheduleId: '__github_pr_watch__', omitted: 0,
      events: [{ deliveryId: 'retry-comment', event: 'issue_comment', action: 'created', repository: 'example/project', receivedAt: Date.now() }] };
    server.push(batch);
    await vi.waitFor(() => expect(batchWarning).toHaveBeenCalledWith('[schedule-webhook] batch not stored', expect.anything()));
    expect(server.frames).not.toContainEqual({ type: 'ack', batchId: batch.batchId });
    expect(host.status(task)?.received).toBe(0);
    server.githubUnavailable = false;
    await host.githubStatus();
    server.push(batch);
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: batch.batchId }));
    expect(host.status(task)?.received).toBe(1);
  });

  // Overflow has no repository/event provenance. It must not wake scripts or
  // agents outside their selected filters; known matching details still persist.
  it('does not widen App task filters for shared overflow metadata', async () => {
    server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [], automationSubscriptions: true };
    const release = schedule('release', ['release.published'], { preset: 'github-app', repositories: ['example/project'] });
    const other = schedule('other', ['issue_comment'], { preset: 'github-app', repositories: ['other/project'] });
    const matching = schedule('matching', ['issue_comment.created'], { preset: 'github-app', repositories: ['example/project'] });
    await start([release, other, matching]);
    await vi.waitFor(() => expect(host.status(matching)?.connected).toBe(true));
    server.push({ batchId: 'unscoped-overflow', endpointId: 'whk-github', scheduleId: '__github_pr_watch__', omitted: 100,
      events: [{ deliveryId: 'overflow-comment', event: 'issue_comment', action: 'created', repository: 'example/project', receivedAt: Date.now() }] });
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'unscoped-overflow' }));
    expect(host.status(release)?.received).toBe(0);
    expect(host.status(other)?.received).toBe(0);
    expect(host.status(matching)?.received).toBe(1);
  });

  // PR #8470: disabling while disconnected, then enabling with a new trigger
  // identity must revoke the previous URL/key even across a process restart.
  // Existing lifecycle tests only disabled while the server was reachable.
  it.each(['signed-out', 'offline'])('replaces the old address after %s disable/re-enable and restart', async (mode) => {
    const original = schedule('s1');
    await start([original]);
    await host.setSecret(original);
    const previous = await host.rotateUrl(original);
    const baseUrl = serverUrl;
    signedIn = mode !== 'signed-out';
    server.unavailable = mode === 'offline';
    await host.stop();
    await start([], baseUrl);
    expect(server.endpoints.get('s1')?.url).toBe(previous.url);
    await host.stop();
    signedIn = true;
    server.unavailable = false;
    const enabled = { ...original, webhookTrigger: { ...original.webhookTrigger!, endpointId: 'new-local-s1' } };
    await start([enabled], baseUrl);
    expect(host.status(enabled)).toMatchObject({ hasSecret: false });
    expect(host.status(enabled)?.url).not.toBe(previous.url);
    expect(server.requests).toContain('DELETE /api/v1/endpoints/whk-s1-r');
    const currentUrl = host.status(enabled)?.url;
    await host.stop();
    await start([enabled], baseUrl);
    expect(host.status(enabled)?.url).toBe(currentUrl);
    expect(server.requests.filter((r) => r === 'DELETE /api/v1/endpoints/whk-s1-r')).toHaveLength(1);
  });

  // Unit: a successful server mutation with a lost reply must still be revoked
  // after the next local identity change; normal offline tests never create it.
  it('remembers an address created by a PUT whose response was lost', async () => {
    server.dropNextUpsertResponse = true;
    await start([schedule('s1')]);
    const oldUrl = server.endpoints.get('s1')?.url;
    expect(oldUrl).toBeTruthy();
    expect(host.status(schedule('s1'))?.url).toBeUndefined();
    await host.stop();
    const enabled = schedule('s1');
    enabled.webhookTrigger!.endpointId = 'new-local-s1';
    await start([enabled], serverUrl);
    expect(server.requests).toContain('DELETE /api/v1/endpoints/whk-s1');
    expect(host.status(enabled)?.url).toBeTruthy();
    expect(host.status(enabled)?.url).not.toBe(oldUrl);
  });

  // Unit: failed revocation must not expose the old connection or accept its
  // queued events. Once recovered, only batches for the replacement can queue.
  it('withholds the old connection until revocation succeeds and ignores its late batches', async () => {
    const original = schedule('s1');
    await start([original]);
    await host.setSecret(original);
    await vi.waitFor(() => expect(host.status(original)?.connected).toBe(true));
    // Welcome starts an asynchronous reconcile; connected alone is not a ready
    // baseline for the revocation scenario below.
    await host.refreshStatus();
    server.push({ batchId: 'before-disable', endpointId: 'whk-s1', scheduleId: 's1', events: [event('before-disable')], omitted: 0 });
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'before-disable' }));
    await host.stop();
    server.rejectDeletes = true;
    const enabled = schedule('s1');
    enabled.webhookTrigger!.endpointId = 'new-local-s1';
    await start([enabled], serverUrl);
    expect(host.status(enabled)?.url).toBeUndefined();
    await expect(host.setSecret(enabled)).rejects.toThrow('Webhook endpoint is not available');
    expect(server.endpoints.get('s1')?.hasSecret).toBe(true);
    expect(server.requests.filter((route) => route.endsWith('/secret'))).toHaveLength(1);
    server.rejectDeletes = false;
    await host.refreshStatus();
    expect(host.status(enabled)).toMatchObject({ hasSecret: false });
    await vi.waitFor(() => expect(host.status(enabled)?.connected).toBe(true));
    server.push({ batchId: 'old', endpointId: 'whk-s1', scheduleId: 's1', events: [event('old')], omitted: 0 });
    server.push({ batchId: 'new', endpointId: server.endpoints.get('s1')!.id, scheduleId: 's1', events: [event('new')], omitted: 0 });
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'new' }));
    expect(server.frames).toContainEqual({ type: 'ack', batchId: 'old' });
    const saved = JSON.parse(fs.readFileSync(path.join(dirs.root, 'schedule-webhooks', 'state.json'), 'utf8'));
    expect(saved.endpoints.s1.pending.map((row: { deliveryId: string }) => row.deliveryId)).toEqual(['new']);
  });

  it('正式模式不开本机端口，地址和密钥来自服务器', async () => {
    await start([schedule('s1', ['check_suite'])]);
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.connected).toBe(true));

    const status = host.status(schedule('s1'));
    expect(status).toMatchObject({ receiver: 'cloud', url: 'https://webhook.test/hooks/whk-s1', hasSecret: false });
    expect(server.endpoints.get('s1')).toMatchObject({ events: ['check_suite'], format: GITHUB_FORMAT });

    const { secret } = await host.setSecret(schedule('s1'));
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(server.endpoints.get('s1')?.secret).toBe(secret);
    expect(host.status(schedule('s1'))?.hasSecret).toBe(true);
    expect(fs.existsSync(path.join(dirs.root, 'schedule-webhooks', 'secrets'))).toBe(false);
  });

  // Account release is authoritative even while the local schedule stays enabled.
  // A normal reconnect must not recreate it; only explicit restore receives a new URL.
  it('账号释放后刷新清单并阻止重建，明确重新连接才生成新地址', async () => {
    server.accountManagement = true;
    await start([schedule('s1')]);
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.connected).toBe(true));
    expect(await host.accountOverview()).toMatchObject({ used: 1, limit: 10 });
    server.push({ batchId: 'release-batch', endpointId: 'whk-s1', scheduleId: 's1', events: [event('pending')], omitted: 0 });
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'release-batch' }));
    await host.releaseEndpoint('whk-s1');
    const saved = JSON.parse(fs.readFileSync(path.join(dirs.root, 'schedule-webhooks', 'state.json'), 'utf8'));
    expect(saved.endpoints.s1).toBeUndefined();
    expect(host.status(schedule('s1'))).toMatchObject({ problem: 'released', hasSecret: false });
    expect(host.status(schedule('s1'))?.url).toBeUndefined();
    await host.refreshStatus();
    expect(server.endpoints.size).toBe(0);
    expect(await host.accountOverview()).toMatchObject({ used: 0 });
    await host.restoreEndpoint(schedule('s1'));
    expect(host.status(schedule('s1'))).toMatchObject({ url: 'https://webhook.test/hooks/whk_restored', hasSecret: false });
    expect(host.status(schedule('s1'))?.problem).toBeUndefined();
  });

  it('旧服务明确提示账号管理未部署，原接收能力继续工作', async () => {
    await start([schedule('s1')]);
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.connected).toBe(true));
    await host.refreshStatus();
    await expect(host.accountOverview()).rejects.toThrow('WEBHOOK_MANAGEMENT_UNAVAILABLE');
    expect(host.status(schedule('s1'))?.url).toBeTruthy();
  });

  it('未登录时不发任何请求也不连接，配置保留；登录后恢复', async () => {
    signedIn = false;
    await start([schedule('s1')]);
    await vi.waitFor(() => expect(host.receiver()).toBe('signed-out'));
    expect(host.status(schedule('s1'))).toMatchObject({ receiver: 'signed-out', hasSecret: false });
    expect(host.status(schedule('s1'))?.url).toBeUndefined();
    await expect(host.setSecret(schedule('s1'))).rejects.toThrow('WEBHOOK_ACCOUNT_REQUIRED');
    expect(server.requests).toEqual([]);
    expect(server.upgrades).toBe(0);

    signedIn = true;
    host.authChanged();
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.connected).toBe(true));
    expect(server.endpoints.has('s1')).toBe(true);
  });

  it('退出登录时断开连接', async () => {
    await start([schedule('s1')]);
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.connected).toBe(true));
    signedIn = false;
    host.authChanged();
    await vi.waitFor(() => expect(server.sockets[0]?.readyState).toBe(server.sockets[0]?.CLOSED));
    expect(host.status(schedule('s1'))).toMatchObject({ receiver: 'signed-out' });
  });

  it('没有部署服务时不可用，也不发请求', async () => {
    await start([schedule('s1')], '');
    await vi.waitFor(() => expect(host.receiver()).toBe('unavailable'));
    expect(server.requests).toEqual([]);
  });

  it('清掉服务器上已不存在任务的地址；筛选没变时不重复写入', async () => {
    const stored = { url: 'u', format: GITHUB_FORMAT, hasSecret: true, status: 'active' as const, lastReceivedAt: null };
    server.endpoints.set('gone', { ...stored, id: 'whk-gone', scheduleId: 'gone', events: [] });
    // 服务器返回的键顺序与本机预设不同，也不应判为有变化。
    server.endpoints.set('s1', { ...stored, id: 'whk-s1', scheduleId: 's1', events: ['a', 'b'], format: { fields: GITHUB_FORMAT.fields, ping: GITHUB_FORMAT.ping, signature: GITHUB_FORMAT.signature, version: 1 } });
    await start([schedule('s1', ['b', 'a'])]);
    await vi.waitFor(() => expect(server.endpoints.has('gone')).toBe(false));
    expect(server.requests.filter((route) => route.startsWith('PUT'))).toEqual([]);
    expect(host.status(schedule('s1'))?.hasSecret).toBe(true);
  });

  it('事件落盘后才确认；重发的批次不重复累加计数', async () => {
    await start([schedule('s1')]);
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.connected).toBe(true));

    const batch = { batchId: 'b1', endpointId: 'whk-s1', scheduleId: 's1', events: [event('d1')], omitted: 2 };
    server.push(batch);
    await vi.waitFor(() => expect(server.frames).toEqual([{ type: 'ack', batchId: 'b1' }]));
    const saved = JSON.parse(fs.readFileSync(path.join(dirs.root, 'schedule-webhooks', 'state.json'), 'utf8')) as {
      endpoints: Record<string, { pending: { deliveryId: string }[]; omitted: number }>;
    };
    expect(saved.endpoints.s1?.pending.map((row) => row.deliveryId)).toEqual(['d1']);
    expect(saved.endpoints.s1?.omitted).toBe(2);

    server.push({ ...batch, batchId: 'b2' });
    await vi.waitFor(() => expect(server.frames).toHaveLength(2));
    const again = JSON.parse(fs.readFileSync(path.join(dirs.root, 'schedule-webhooks', 'state.json'), 'utf8')) as typeof saved;
    expect(again.endpoints.s1?.pending).toHaveLength(1);
    expect(again.endpoints.s1?.omitted).toBe(2);
  });

  it('落盘失败时不确认，让服务器保留事件', async () => {
    await start([schedule('s1')]);
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.connected).toBe(true));
    fs.rmSync(path.join(dirs.root, 'schedule-webhooks'), { recursive: true, force: true });
    fs.writeFileSync(path.join(dirs.root, 'schedule-webhooks'), 'not a directory');

    server.push({ batchId: 'b1', endpointId: 'whk-s1', scheduleId: 's1', events: [event('d1')], omitted: 0 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(server.frames).toEqual([]);
  });

  it('确认已删除任务的批次，避免服务器反复重发；丢弃格式不对的帧', async () => {
    await start([schedule('s1')]);
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.connected).toBe(true));
    server.push({ batchId: 'bad', endpointId: 'x', scheduleId: 's1', events: [{ event: 'no-delivery-id' }], omitted: 0 });
    server.push({ batchId: 'b1', endpointId: 'x', scheduleId: 'deleted', events: [event('d1')], omitted: 0 });
    await vi.waitFor(() => expect(server.frames).toEqual([{ type: 'ack', batchId: 'b1' }]));
  });

  it('token 到期后刷新并重连', async () => {
    await start([schedule('s1')]);
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.connected).toBe(true));
    server.validToken = 'token-2';
    refresh.mockImplementation(async () => {
      token = 'token-2';
      return true;
    });

    server.sockets[0]?.close(4401, 'token expired');
    await vi.waitFor(() => expect(server.sockets).toHaveLength(2));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('升级被 401 拒绝时只强制刷新一次，不形成刷新风暴', async () => {
    server.rejectUpgrades = 100;
    await start([schedule('s1')]);
    await vi.waitFor(() => expect(server.upgrades).toBeGreaterThanOrEqual(2));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('接收次数用完时告知用户一次，到恢复时刻自动解除，重连不重复提醒', async () => {
    const onQuotaExhausted = vi.fn();
    await start([schedule('s1')], undefined, onQuotaExhausted);
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.connected).toBe(true));

    const resetAt = Date.now() + 60_000;
    server.sockets[0]?.send(JSON.stringify({ type: 'quota', limit: 3000, resetAt }));
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.problem).toBe('quota'));
    expect(host.status(schedule('s1'))).toMatchObject({ quotaLimit: 3000, quotaResetAt: resetAt, connected: true });
    expect(onQuotaExhausted).toHaveBeenCalledExactlyOnceWith({ limit: 3000, resetAt });

    server.sockets[0]?.send(JSON.stringify({ type: 'quota', limit: 3000, resetAt }));
    server.sockets[0]?.send(JSON.stringify({ type: 'quota', limit: 'bad' }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onQuotaExhausted).toHaveBeenCalledTimes(1);

    server.sockets[0]?.send(JSON.stringify({ type: 'quota', limit: 3000, resetAt: Date.now() + 15 }));
    await vi.waitFor(() => expect(onQuotaExhausted).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => {
      const status = host.status(schedule('s1'));
      expect(status?.problem).toBeUndefined();
      expect(status?.quotaResetAt).toBeUndefined();
    });
  });

  it('账号被封停优先于接收次数提示', async () => {
    await start([schedule('s1')], undefined);
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.connected).toBe(true));
    server.sockets[0]?.send(JSON.stringify({ type: 'quota', limit: 3000, resetAt: Date.now() + 60_000 }));
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.problem).toBe('quota'));
    server.sockets[0]?.close(4403, 'account suspended');
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.problem).toBe('suspended'));
  });

  it('账号被封停后不再重连，界面能看到原因', async () => {
    await start([schedule('s1')]);
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.connected).toBe(true));
    server.sockets[0]?.close(4403, 'account suspended');
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.problem).toBe('suspended'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(server.upgrades).toBe(1);
  });

  it('被同一设备的新连接替换后不抢回来', async () => {
    await start([schedule('s1')]);
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.connected).toBe(true));
    server.sockets[0]?.close(4409, 'replaced');
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.connected).toBe(false));
    // PR #8470: the old test only waited; normal status/scheduler refreshes
    // must also leave the replacement connection alone (real HTTP/WS fixture).
    await host.refreshStatus();
    scheduler.emit('changed');
    await host.refreshStatus();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(server.upgrades).toBe(1);
    signedIn = false;
    host.authChanged(true);
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.receiver).toBe('signed-out'));
    signedIn = true;
    host.authChanged(true);
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.connected).toBe(true));
    expect(server.upgrades).toBe(2);
  });

  it('地址数超限只影响超出的任务', async () => {
    server.endpointLimit = 1;
    await start([schedule('s1'), schedule('s2')]);
    await vi.waitFor(() => expect(host.status(schedule('s2'))?.problem).toBe('limit'));
    expect(host.status(schedule('s1'))?.url).toBeDefined();
    expect(host.status(schedule('s2'))?.url).toBeUndefined();
  });

  it('REST 收到 401 时刷新一次再重试', async () => {
    server.validToken = 'token-2';
    refresh.mockImplementation(async () => {
      token = 'token-2';
      return true;
    });
    await start([schedule('s1')]);
    await vi.waitFor(() => expect(server.endpoints.has('s1')).toBe(true));
  });

  it('发送方随任务同步：粘贴的密钥原样提交，关闭签名后不能设置密钥，地址可以更换', async () => {
    const stripe = schedule('s1', [], { preset: 'stripe' });
    await start([stripe]);
    await vi.waitFor(() => expect(host.status(stripe)?.connected).toBe(true));
    expect(server.endpoints.get('s1')?.format).toMatchObject({ signature: { header: 'stripe-signature', key: 'v1' } });

    const requests = server.requests.length;
    await expect(host.setSecret(stripe, 'short')).rejects.toThrow('WEBHOOK_SECRET_INVALID');
    expect(server.requests).toHaveLength(requests);
    expect(await host.setSecret(stripe, 'whsec_from_stripe_dashboard')).toEqual({});
    expect(server.endpoints.get('s1')?.secret).toBe('whsec_from_stripe_dashboard');

    const gitlab = schedule('s1', [], { preset: 'gitlab' });
    scheduler.schedules = [gitlab];
    scheduler.emit('changed');
    await vi.waitFor(() => expect(server.endpoints.get('s1')?.format).toMatchObject({ signature: { header: 'webhook-signature' } }));
    expect((await host.setSecret(gitlab)).secret).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);

    const unsigned = schedule('s1', [], { preset: 'gitlab', signed: false });
    scheduler.schedules = [unsigned];
    scheduler.emit('changed');
    await vi.waitFor(() => expect(server.endpoints.get('s1')?.format).toMatchObject({ signature: null }));
    await expect(host.setSecret(unsigned)).rejects.toThrow('WEBHOOK_UNSIGNED');

    expect(await host.rotateUrl(unsigned)).toEqual({ url: 'https://webhook.test/hooks/whk-s1-r' });
    expect(host.status(unsigned)?.url).toBe('https://webhook.test/hooks/whk-s1-r');
  });

  it('本机认不出的发送方沿用服务器上的格式，新地址则报错而不是按 GitHub 创建', async () => {
    const custom = { ...GITHUB_FORMAT, signature: null };
    server.endpoints.set('s1', { id: 'whk-s1', url: 'u', scheduleId: 's1', events: [], format: custom, hasSecret: false, status: 'active', lastReceivedAt: null });
    const future = { preset: 'from-a-newer-version' } as unknown as ScheduleWebhookSource;
    await start([schedule('s1', ['push'], future), schedule('s2', [], future)]);
    await vi.waitFor(() => expect(server.endpoints.get('s1')?.events).toEqual(['push']));
    expect(server.endpoints.get('s1')?.format).toEqual(custom);
    await vi.waitFor(() => expect(host.status(schedule('s2'))?.problem).toBe('unsupported'));
    expect(server.endpoints.has('s2')).toBe(false);
  });

  // 服务器版本落后于客户端时，它拒绝的是格式本身：这不是暂时性的，不能显示成“暂时不可用”。
  it('服务器不认发送方格式时不显示成暂时不可用', async () => {
    server.rejectUpsert = true;
    await start([schedule('s1', ['push'])]);
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.problem).toBe('unsupported'));
  });

  it('没有任务需要接收时不保持连接', async () => {
    await start([schedule('s1')]);
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.connected).toBe(true));
    scheduler.schedules = [];
    scheduler.emit('changed');
    await vi.waitFor(() => expect(server.endpoints.size).toBe(0));
    await vi.waitFor(() => expect(server.sockets[0]?.readyState).toBe(server.sockets[0]?.CLOSED));
  });
});

// New protocol outcome: managed GitHub events reach only active PR follow-up gates,
// through the production remote receiver; stale account deliveries cannot cross owners.
it('returns the completed GitHub snapshot even when another refresh is queued', async () => {
  const server = new FakeServer();
  server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [] };
  const baseUrl = await server.listen();
  const remote = new ScheduleWebhookRemote({ baseUrl: () => baseUrl, getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false, fetch, socketOptions: async () => ({}), logger: {}, onBatch: async () => {} });
  try {
    await remote.sync([]);
    // Opening settings and regaining focus can ask for the same state together.
    const results = await Promise.allSettled([remote.githubStatus(), remote.githubStatus()]);
    for (const result of results) {
      expect(result.status).toBe('fulfilled');
      if (result.status === 'fulfilled') expect(result.value.login).toBe('example-user');
    }
    // A genuine failed refresh must still reject instead of claiming stale success.
    server.unavailable = true;
    await expect(remote.githubStatus()).rejects.toThrow('GITHUB_CONNECTION_UNAVAILABLE');
    server.unavailable = false;
    await expect(remote.githubStatus()).resolves.toMatchObject({ login: 'example-user' });
  } finally { remote.stop(); await server.close(); }
});

// server-channel-review「失败、重试与恢复」：服务器持续 5xx 时，旧实现每 60 秒重试一次，任务
// 每次变化（运行结束、下次触发时间更新）还会立刻再请求，一台机器 6 小时 659 次失败请求。
// 最小失败输入：同步失败后连发 5 次任务变化 → 旧实现 5 次 GET /endpoints，现在 0 次；
// 重试间隔 60 秒 → 约 120 秒；恢复后清零。生产入口：ScheduleWebhookRemote.sync/refresh + 假服务器。
it('backs off failed endpoint syncs instead of retrying on every task change', async () => {
  const server = new FakeServer();
  const baseUrl = await server.listen();
  const warn = vi.fn();
  const remote = new ScheduleWebhookRemote({ baseUrl: () => baseUrl, getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false, fetch, socketOptions: async () => ({}), logger: { warn }, onBatch: async () => {} });
  const listCalls = () => server.requests.filter(route => route === 'GET /api/v1/endpoints').length;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    server.unavailable = true;
    await remote.sync([]);
    expect(listCalls()).toBe(1);
    for (let index = 0; index < 5; index += 1) await remote.sync([]);
    await remote.refresh({ passive: true });
    expect(listCalls()).toBe(1);

    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(listCalls()).toBe(2));
    // Second failure: 120s with up to 20% jitter, so nothing within the first 90s.
    await vi.advanceTimersByTimeAsync(90_000);
    expect(listCalls()).toBe(2);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(listCalls()).toBe(3));
    expect(warn).toHaveBeenLastCalledWith('[schedule-webhook] sync failed', expect.objectContaining({ failures: 3 }));

    // Explicit refreshes (opening the status panel, server notices) still try immediately.
    server.unavailable = false;
    await remote.refresh();
    expect(listCalls()).toBe(4);
    await remote.sync([schedule('after-recovery')]);
    expect(listCalls()).toBe(4);
    expect(server.endpoints.has('after-recovery')).toBe(true);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(listCalls()).toBe(4);
    // Recovery must cancel the old 4-minute timer: a fresh failure retries
    // after the first backoff interval, not the previous timer's remainder.
    server.unavailable = true;
    await remote.refresh();
    expect(listCalls()).toBe(5);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(listCalls()).toBe(6);
  } finally { remote.stop(); vi.clearAllTimers(); vi.useRealTimers(); await server.close(); }
});

// Regression value (server-channel-review: retry paths must not multiply): the existing
// task-change test misses WebSocket pings. With a live socket and failed HTTP sync,
// each ping used to issue another GET /endpoints. This unit test exercises the
// production sync/ping path against the loopback fake server and counts requests.
it('does not let GitHub health pings bypass failed endpoint sync backoff', async () => {
  const server = new FakeServer();
  server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [] };
  const baseUrl = await server.listen();
  const url = 'https://github.com/example/project/pull/12';
  const remote = new ScheduleWebhookRemote({ baseUrl: () => baseUrl, getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false, fetch, socketOptions: async () => ({}), logger: {}, onBatch: async () => {} });
  const listCalls = () => server.requests.filter(route => route === 'GET /api/v1/endpoints').length;
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now');
  try {
    const follow = { id: 'follow', name: 'Follow', status: 'active', recurring: true,
      preRunHook: { command: `node gate ${url}` } } as Schedule;
    await remote.sync([follow]);
    await vi.waitFor(() => expect(remote.isConnected()).toBe(true));
    await expect(remote.githubStatus()).resolves.toMatchObject({ login: 'example-user' });
    const beforeFailure = listCalls();
    server.unavailable = true;
    await remote.refresh();
    expect(listCalls()).toBe(beforeFailure + 1);
    clock.mockReturnValue(now + 1_000_000);
    const firstPong = new Promise<void>(resolve => server.sockets.at(-1)!.once('pong', () => resolve()));
    server.sockets.at(-1)!.ping();
    await firstPong;
    await remote.sync([follow]); // waits for any health read queued by the ping
    expect(listCalls()).toBe(beforeFailure + 1);
    clock.mockReturnValue(now + 1_061_000);
    const secondPong = new Promise<void>(resolve => server.sockets.at(-1)!.once('pong', () => resolve()));
    server.sockets.at(-1)!.ping();
    await secondPong;
    await remote.sync([follow]);
    expect(listCalls()).toBe(beforeFailure + 1);
  } finally { clock.mockRestore(); remote.stop(); await server.close(); }
});

it('discards a GitHub reconciliation response after the account is paused', async () => {
  const server = new FakeServer();
  server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [] };
  const baseUrl = await server.listen();
  let complete!: () => void;
  const pending = new Promise<void>(resolve => { complete = resolve; });
  let waiting = false;
  const onChanged = vi.fn();
  const remote = new ScheduleWebhookRemote({ baseUrl: () => baseUrl, getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false, fetch: async (input, init) => {
      const response = await fetch(input, init);
      if (String(input).endsWith('/github')) { waiting = true; await pending; }
      return response;
    }, socketOptions: async () => ({}), logger: {}, onBatch: async () => {}, onChanged });
  try {
    const sync = remote.sync([]);
    await vi.waitFor(() => expect(waiting).toBe(true));
    remote.pause();
    onChanged.mockClear();
    complete();
    await sync;
    expect(onChanged).not.toHaveBeenCalled();
    expect(remote.isConnected()).toBe(false);
    expect(server.requests).not.toContain('PUT /api/v1/github/repositories');
  } finally { complete(); remote.stop(); await server.close(); }
});

it('routes managed GitHub events to matching active follow-ups and acknowledges after processing', async () => {
  const server = new FakeServer();
  server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [] };
  const baseUrl = await server.listen();
  let complete!: () => void;
  const pending = new Promise<void>(resolve => { complete = resolve; });
  const onGithubPrs = vi.fn<(urls: string[], isCurrent: () => boolean, refresh: GithubPrRefresh) => Promise<void>>(
    (_urls, _isCurrent, refresh) => refresh.reason === 'reconnect' ? Promise.resolve() : pending);
  const onBatch = vi.fn(async () => {});
  const remote = new ScheduleWebhookRemote({ baseUrl: () => baseUrl, getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false, fetch, socketOptions: async () => ({}), logger: {}, onBatch, onGithubPrs });
  const follow = (number: number, status = 'active') => ({ id: `follow-${number}`, name: 'Follow PR', status,
    recurring: true, manual: false, preRunHook: { command: `node gate.mjs https://github.com/example/project/pull/${number}` } }) as Schedule;
  try {
    await remote.sync([follow(12), follow(123), follow(9, 'paused')]);
    await vi.waitFor(() => expect(remote.githubEventsHealthy('https://github.com/example/project/pull/12')).toBe(true));
    expect(onGithubPrs.mock.calls[0]?.[0]).toEqual(['https://github.com/example/project/pull/12', 'https://github.com/example/project/pull/123']);
    onGithubPrs.mockClear();
    server.push({ batchId: 'github-batch', endpointId: 'whk-github', scheduleId: '__github_pr_watch__', omitted: 0,
      events: [{ deliveryId: 'g-1', event: 'pull_request_review_comment', repository: 'example/project', number: 12, receivedAt: 1 }] });
    await vi.waitFor(() => expect(onGithubPrs).toHaveBeenCalledOnce());
    expect(onGithubPrs.mock.calls[0]?.[0]).toEqual(['https://github.com/example/project/pull/12']);
    expect(onGithubPrs.mock.calls[0]?.[2].reviews).toEqual(['https://github.com/example/project/pull/12']);
    expect(onBatch).not.toHaveBeenCalled();
    expect(server.frames).not.toContainEqual({ type: 'ack', batchId: 'github-batch' });
    expect(server.github.repositories).toEqual(['example/project']);
    complete();
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'github-batch' }));
    const stillCurrent = onGithubPrs.mock.calls[0]?.[1];
    expect(stillCurrent?.()).toBe(true);
    remote.pause();
    expect(stillCurrent?.()).toBe(false);
  } finally { complete(); remote.stop(); await server.close(); }
});

// Production routing/ACK entry, real loopback WS with a fake server. Missing CI
// numbers used to fan out to every PR; omitted batches used to be silently ACKed.
it('matches CI by current commit, without matching unrelated or ambiguous unknown commits', () => {
  const urls = [12, 13, 14].map(n => `https://github.com/example/project/pull/${n}`);
  const heads = { [urls[0]!]: 'a'.repeat(40), [urls[1]!]: 'b'.repeat(40), [urls[2]!]: 'a'.repeat(40) };
  const ci = { deliveryId: 'ci', event: 'check_run', receivedAt: 1, repository: 'EXAMPLE/PROJECT', headSha: 'a'.repeat(40) };
  expect(matchingGithubPrs(urls, [ci], heads)).toEqual([urls[0], urls[2]]);
  expect(matchingGithubPrs(urls, [{ ...ci, headSha: 'c'.repeat(40) }], heads)).toEqual([]);
  expect(matchingGithubPrs(urls, [{ ...ci, headSha: undefined }], heads)).toEqual([]);
  expect(matchingGithubPrs(urls, [{ ...ci, number: 13 }], heads)).toEqual([urls[1]]);
  expect(matchingGithubPrs(urls, [{ ...ci, repository: 'other/project' }], heads)).toEqual([]);
});

it('recovers omissions before ACK, retries failed recovery, and reduces polling only while delivery is healthy', async () => {
  const server = new FakeServer();
  server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [] };
  const baseUrl = await server.listen();
  const urls = [12, 13].map(n => `https://github.com/example/project/pull/${n}`);
  const heads = { [urls[0]!]: 'a'.repeat(40), [urls[1]!]: 'b'.repeat(40) };
  const onGithubPrs = vi.fn<(urls: string[], current: () => boolean, refresh: GithubPrRefresh) => Promise<void>>(async () => {});
  const remote = new ScheduleWebhookRemote({ baseUrl: () => baseUrl, getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false, fetch, socketOptions: async () => ({}), logger: {}, onBatch: async () => {},
    onGithubPrs, githubPrHeads: async () => heads });
  const follows = urls.map(url => ({ id: url, name: 'Follow', status: 'active', recurring: true,
    preRunHook: { command: `node gate ${url}` } }) as Schedule);
  const batch = (batchId: string, omitted: number, headSha = heads[urls[0]!]!) => ({ batchId, omitted,
    endpointId: 'whk-github', scheduleId: '__github_pr_watch__',
    events: [{ deliveryId: batchId, event: 'check_run', repository: 'example/project', headSha, receivedAt: 1 }] });
  try {
    await remote.sync(follows);
    await vi.waitFor(() => expect(remote.githubEventsHealthy(urls[0]!)).toBe(true));
    expect(remote.githubEventsHealthy('https://github.com/example/project/pull/99')).toBe(false);
    onGithubPrs.mockClear();
    server.push(batch('ci', 0));
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'ci' }));
    expect(onGithubPrs.mock.calls[0]?.[0]).toEqual([urls[0]]);
    expect(onGithubPrs.mock.calls[0]?.[2]).toEqual({ reason: 'event', notify: [] });

    onGithubPrs.mockRejectedValueOnce(new Error('offline'));
    server.push(batch('lost', 30));
    await vi.waitFor(() => expect(remote.githubEventsHealthy(urls[0]!)).toBe(false));
    expect(onGithubPrs.mock.calls.at(-1)?.[0]).toEqual(urls);
    expect(server.frames).not.toContainEqual({ type: 'ack', batchId: 'lost' });
    server.push(batch('lost', 30));
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'lost' }));
    expect(onGithubPrs.mock.calls.at(-1)?.[2]).toEqual({ reason: 'overflow', notify: urls });
    expect(remote.githubEventsHealthy(urls[0]!)).toBe(true);

    const date = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 71_000);
    expect(remote.githubEventsHealthy(urls[0]!)).toBe(false);
    date.mockRestore();
    server.sockets.at(-1)!.send(JSON.stringify({ type: 'quota', limit: 3000, resetAt: Date.now() + 60_000 }));
    await vi.waitFor(() => expect(remote.githubEventsHealthy(urls[0]!)).toBe(false));
    remote.pause();
    expect(remote.githubEventsHealthy(urls[0]!)).toBe(false);
    await remote.sync(follows);
    await vi.waitFor(() => expect(remote.githubEventsHealthy(urls[0]!)).toBe(true));
    expect(onGithubPrs.mock.calls.at(-1)?.[2].reason).toBe('reconnect');
    await remote.sync([follows[0]!]);
    expect(remote.githubEventsHealthy(urls[1]!)).toBe(false);
  } finally { remote.stop(); await server.close(); }
});

it('keeps the App connection visible when baseline reads fail, and excludes unavailable repositories', async () => {
  const server = new FakeServer();
  server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [] };
  const baseUrl = await server.listen();
  const url = 'https://github.com/example/project/pull/12';
  const onGithubPrs = vi.fn<() => Promise<void>>(async () => { throw new Error('PR_VERIFICATION_FAILED'); });
  const time = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(time);
  const remote = new ScheduleWebhookRemote({ baseUrl: () => baseUrl, getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false, fetch, socketOptions: async () => ({}), logger: {}, onBatch: async () => {}, onGithubPrs });
  try {
    await remote.sync([{ id: 'follow', name: 'Follow', status: 'active', recurring: true, preRunHook: { command: `node gate ${url}` } } as Schedule]);
    await vi.waitFor(() => expect(onGithubPrs).toHaveBeenCalled());
    expect(remote.githubEventsHealthy(url)).toBe(false);
    await expect(remote.githubStatus()).resolves.toMatchObject({ login: 'example-user', repositories: ['example/project'] });
    onGithubPrs.mockImplementation(async () => {});
    await remote.refresh();
    await vi.waitFor(() => expect(remote.githubEventsHealthy(url)).toBe(true));
    const registrations = server.requests.filter(route => route === 'PUT /api/v1/github/repositories').length;
    server.github.deliveryHealthy = false;
    clock.mockReturnValue(time + 60_001);
    server.sockets.at(-1)!.ping();
    await vi.waitFor(() => expect(remote.githubEventsHealthy(url)).toBe(false));
    server.github.deliveryHealthy = true;
    clock.mockReturnValue(time + 120_002);
    server.sockets.at(-1)!.ping();
    await vi.waitFor(() => expect(remote.githubEventsHealthy(url)).toBe(true));
    clock.mockReturnValue(time + 220_003);
    expect(remote.githubEventsHealthy(url)).toBe(false); // A stale status cannot hide a failed drain.
    server.sockets.at(-1)!.ping();
    await vi.waitFor(() => expect(remote.githubEventsHealthy(url)).toBe(true));
    expect(server.requests.filter(route => route === 'PUT /api/v1/github/repositories')).toHaveLength(registrations);
    server.github.unavailable = ['example/project'];
    await remote.refresh();
    expect(remote.githubEventsHealthy(url)).toBe(false);
  } finally { clock.mockRestore(); remote.stop(); await server.close(); }
});

// Real HTTP wire: narrowing/changing PRs in the same repository must reach the
// server; legacy servers must receive the original body and keep quota behavior.
it('negotiates precise PR subscriptions and separates custom Webhook quota from built-in GitHub delivery', async () => {
  const onQuotaExhausted = vi.fn();
  const server = new FakeServer();
  server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [],
    prSubscriptions: true, dailyQuotaExempt: true };
  const baseUrl = await server.listen();
  const follow = (number: number) => ({ id: String(number), name: 'Follow', status: 'active', recurring: true,
    preRunHook: { command: `node gate https://github.com/example/project/pull/${number}` } }) as Schedule;
  const remote = new ScheduleWebhookRemote({ baseUrl: () => baseUrl, getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false, fetch, socketOptions: async () => ({}), logger: {},
    onBatch: async () => {}, onGithubPrs: async () => {}, onQuotaExhausted });
  try {
    await remote.sync([follow(12), { ...follow(99), webhookTrigger: {
      endpointId: 'explicit-app', source: { preset: 'github-app', repositories: ['example/project'] },
    } }]);
    await vi.waitFor(() => expect(remote.githubEventsHealthy('https://github.com/example/project/pull/12')).toBe(true));
    expect(server.githubSubscriptionBodies.at(-1)).toEqual({ repositories: ['example/project'],
      pullRequests: [{ repository: 'example/project', number: 12 }] });
    await remote.sync([follow(13)]);
    expect(server.githubSubscriptionBodies.at(-1)?.pullRequests).toEqual([{ repository: 'example/project', number: 13 }]);
    server.sockets.at(-1)!.send(JSON.stringify({ type: 'quota', limit: 3000, resetAt: Date.now() + 60_000 }));
    await vi.waitFor(() => expect(remote.quota()).not.toBeNull());
    expect(onQuotaExhausted).not.toHaveBeenCalled();
    expect(remote.githubEventsHealthy('https://github.com/example/project/pull/13')).toBe(true);
    delete server.github.prSubscriptions;
    delete server.github.dailyQuotaExempt;
    await remote.refresh();
    expect(server.githubSubscriptionBodies.at(-1)).toEqual({ repositories: ['example/project'] });
    expect(remote.githubEventsHealthy('https://github.com/example/project/pull/13')).toBe(false);
  } finally { remote.stop(); await server.close(); }
});

// Native callback uses a real ephemeral loopback listener; only the authenticated
// server requests are substituted. No OAuth credential is needed by this regression.
it('returns OAuth through the initiating Desktop once, with a matching private verifier', async () => {
  let input!: { state: string; codeChallenge: string; redirectUri: string };
  const onConnected = vi.fn();
  const complete = vi.fn<(input: { state: string; code: string; verifier: string }) => Promise<{ url: string }>>(
    async () => ({ url: 'https://github.com/apps/example-app/installations/new' }));
  const attempt = await beginGithubConnect({ start: async value => {
    input = value; return { url: `https://github.com/login/oauth/authorize?state=${value.state}&code_challenge_method=S256` };
  },
    complete, onConnected, isCurrent: () => true });
  try {
    expect(new URL(input.redirectUri).hostname).toBe('127.0.0.1');
    expect((await fetch(`${input.redirectUri}?state=wrong&code=synthetic`, { redirect: 'manual' })).status).toBe(400);
    expect(complete).not.toHaveBeenCalled();
    const response = await fetch(`${input.redirectUri}?state=${input.state}&code=synthetic`, { redirect: 'manual' });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('https://github.com/apps/example-app/installations/new');
    expect(complete).toHaveBeenCalledTimes(1);
    const redemption = complete.mock.calls[0]![0];
    expect(redemption.state).toBe(input.state);
    expect(createHash('sha256').update(redemption.verifier).digest('base64url')).toBe(input.codeChallenge);
    expect(onConnected).toHaveBeenCalledTimes(1);
  } finally { attempt.close(); }
});

it('rejects the legacy unbound OAuth flow before opening the browser and closes its listener', async () => {
  let redirect = '';
  const complete = vi.fn();
  await expect(beginGithubConnect({
    start: async input => {
      redirect = input.redirectUri;
      return { url: 'https://github.com/login/oauth/authorize?state=legacy-server-state&code_challenge_method=S256' };
    },
    complete, onConnected: vi.fn(), isCurrent: () => true,
  })).rejects.toThrow('GITHUB_CLIENT_BINDING_UNSUPPORTED');
  await expect(fetch(redirect)).rejects.toThrow();
  expect(complete).not.toHaveBeenCalled();
});

// A slow GitHub API must not hold the ordinary Webhook ACK lane or account controls.
// Unit HTTP boundary: repeated UI/task refreshes must read status without rewriting
// an unchanged subscription; changing the watched PR must still register once.
it('keeps the acknowledged subscription across refresh and connection checks', async () => {
  const server = new FakeServer();
  server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [], prSubscriptions: true };
  const baseUrl = await server.listen();
  const remote = new ScheduleWebhookRemote({ baseUrl: () => baseUrl, getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false, fetch, socketOptions: async () => ({}), logger: {},
    onBatch: async () => {}, onGithubPrs: async () => {} });
  const follow = (number: number) => ({ ...schedule('follow'), webhookTrigger: undefined, recurring: true,
    preRunHook: { command: `node gate.mjs https://github.com/example/project/pull/${number}` } }) as Schedule;
  try {
    await remote.sync([follow(1)]);
    await vi.waitFor(() => expect(remote.githubEventsHealthy('https://github.com/example/project/pull/1')).toBe(true));
    const count = server.githubSubscriptionBodies.length;
    await remote.refresh();
    await remote.githubStatus();
    await remote.refresh();
    expect(server.githubSubscriptionBodies).toHaveLength(count);
    const requestsAfterExplicitRefresh = server.requests.length;
    // Schedule run completions that only advance timing fields must not re-query /api/v1/github.
    await remote.sync([{ ...follow(1), lastFiredAt: 100, lastFinishedAt: 120, nextFireAt: 420 } as Schedule]);
    expect(server.requests).toHaveLength(requestsAfterExplicitRefresh);
    await remote.sync([follow(2)]);
    expect(server.githubSubscriptionBodies).toHaveLength(count + 1);
  } finally { remote.stop(); await server.close(); }
});

// 测试价值
// - 生产入口与可观察结果：ScheduleWebhookRemote.sync 在远端请求尚未完成时本地订阅发生变化（含 A->B 与已同步 A 下的 B->A 回退），未落地的指纹绝不会被标为已同步，最终服务器订阅与最新本地集合一致。
// - 规则依据：docs/dev-rules/server-channel-review.md —— 单飞对账必须绑定发起时的不可变快照，禁止把在途期间新产生的本地订阅变更静默吞掉。
// - 现有覆盖缺口：既有测试仅串行 await remote.sync(...)，未覆盖 PUT /api/v1/github/repositories 在途期间并发修改 followed PRs。
// - 最小失败输入：卡住在途 PUT /api/v1/github/repositories 时连续调用 remote.sync([follow(1), follow(2)]) 及回退到 [follow(1)]。
// - tier：unit（回环 HTTP/WS 假服务器）。
it('never marks an unsynced subscription fingerprint as synced when local PRs change mid-flight', async () => {
  const server = new FakeServer();
  server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [], prSubscriptions: true };
  const baseUrl = await server.listen();
  let holdPut = false;
  let putEntered = false;
  let releasePut!: () => void;
  const resetGate = () => {
    putEntered = false;
    return new Promise<void>((resolve) => {
      releasePut = resolve;
    });
  };
  let putGate = resetGate();
  const remote = new ScheduleWebhookRemote({
    baseUrl: () => baseUrl,
    getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false,
    fetch: async (input, init) => {
      if (holdPut && String(input).endsWith('/api/v1/github/repositories') && init?.method === 'PUT') {
        putEntered = true;
        holdPut = false;
        await putGate;
      }
      return fetch(input, init);
    },
    socketOptions: async () => ({}),
    logger: {},
    onBatch: async () => {},
    onGithubPrs: async () => {},
  });
  const follow = (number: number) => ({
    id: `follow-${number}`,
    name: `Follow #${number}`,
    status: 'active',
    recurring: true,
    preRunHook: { command: `node gate.mjs https://github.com/example/project/pull/${number}` },
  }) as Schedule;
  try {
    // Case 1: [1] is in flight when local state expands to [1, 2] -> server MUST converge to [1, 2].
    holdPut = true;
    const firstSync = remote.sync([follow(1)]);
    await vi.waitFor(() => expect(putEntered).toBe(true));
    const secondSync = remote.sync([follow(1), follow(2)]);
    releasePut();
    await Promise.all([firstSync, secondSync]);
    expect(server.githubSubscriptionBodies.at(-1)?.pullRequests).toEqual([
      { repository: 'example/project', number: 1 },
      { repository: 'example/project', number: 2 },
    ]);

    // Case 2 (ABA): [1, 2] is already synced; [1] starts in flight, then local state reverts to [1, 2]
    // before [1] finishes -> pendingReconciles prevents short-circuiting on stale localSyncKey=[1, 2].
    putGate = resetGate();
    holdPut = true;
    const shrinkSync = remote.sync([follow(1)]);
    await vi.waitFor(() => expect(putEntered).toBe(true));
    const revertSync = remote.sync([follow(1), follow(2)]);
    releasePut();
    await Promise.all([shrinkSync, revertSync]);
    expect(server.githubSubscriptionBodies.at(-1)?.pullRequests).toEqual([
      { repository: 'example/project', number: 1 },
      { repository: 'example/project', number: 2 },
    ]);
  } finally {
    releasePut?.();
    remote.stop();
    await server.close();
  }
});

// Installing the App changes permissions without changing the followed PRs.
// Only the explicit browser round trip may bypass subscription deduplication.
it.each(['installation', 'oauth', 'retry', 'early-installation', 'early-oauth'])('rechecks repositories after installation (%s) without repeated background writes', async (outcome) => {
  const server = new FakeServer();
  const installUrl = 'https://github.com/apps/example-app/installations/new';
  server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [], installUrl };
  server.githubAllowedRepositories = [];
  const baseUrl = await server.listen();
  const remote = new ScheduleWebhookRemote({ baseUrl: () => baseUrl, getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false, fetch, socketOptions: async () => ({}), logger: {},
    onBatch: async () => {}, onGithubPrs: async () => {} });
  const follow = { ...schedule('follow'), webhookTrigger: undefined, recurring: true,
    preRunHook: { command: 'node gate.mjs https://github.com/example/project/pull/1' } } as Schedule;
  try {
    await remote.sync([follow]);
    await expect(remote.githubStatus()).resolves.toMatchObject({ repositories: [], unavailable: ['example/project'] });
    if (outcome.endsWith('oauth')) {
      await remote.connectGithub();
      const { redirectUri, state } = server.githubConnect!;
      // Only the ephemeral port comes from the captured request. Keep the test
      // request on loopback even if a broken callback advertises another host.
      const port = Number(new URL(redirectUri).port);
      const callback = await fetch(`http://127.0.0.1:${port}/github/callback?state=${encodeURIComponent(state)}&code=synthetic`, { redirect: 'manual' });
      expect(callback.headers.get('location')).toBe(installUrl);
    } else {
      await expect(remote.installGithub()).resolves.toBe(installUrl);
    }
    // Regular task refreshes while the browser is open must not consume the pending recheck.
    await remote.refresh();
    let registrations = outcome.endsWith('oauth') ? 2 : 1;
    expect(server.githubSubscriptionBodies).toHaveLength(registrations);
    if (outcome.startsWith('early-')) {
      // PR #10508: a successful status read is not installation completion.
      // The user returns once before granting access, then returns after granting it.
      await expect(remote.githubStatus()).resolves.toMatchObject({ repositories: [], unavailable: ['example/project'] });
      registrations++;
      expect(server.githubSubscriptionBodies).toHaveLength(registrations);
      await remote.refresh();
      expect(server.githubSubscriptionBodies).toHaveLength(registrations);
    }
    server.githubAllowedRepositories = ['example/project'];
    if (outcome === 'retry') {
      server.githubUnavailable = true;
      await expect(remote.githubStatus()).rejects.toThrow();
      server.githubUnavailable = false;
    }
    await expect(remote.githubStatus()).resolves.toMatchObject({ repositories: ['example/project'], unavailable: [] });
    expect(server.githubSubscriptionBodies).toHaveLength(registrations + 1);
    await remote.refresh();
    await remote.githubStatus();
    expect(server.githubSubscriptionBodies).toHaveLength(registrations + 1);
  } finally { remote.stop(); await server.close(); }
});

it('keeps ordinary Webhooks and connection status usable while a GitHub batch is waiting', async () => {
  const server = new FakeServer();
  server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [], automationSubscriptions: true };
  const baseUrl = await server.listen();
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const onGithubPrs = vi.fn(async (_urls: string[], _current: () => boolean, refresh: GithubPrRefresh) => {
    if (refresh.reason === 'event') await waiting;
  });
  const onBatch = vi.fn(async () => {});
  const onGithubBatch = vi.fn(async () => {});
  const remote = new ScheduleWebhookRemote({ baseUrl: () => baseUrl, getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false, fetch, socketOptions: async () => ({}), logger: {}, onBatch, onGithubPrs, onGithubBatch });
  const url = 'https://github.com/example/project/pull/1';
  try {
    await remote.sync([schedule('app', ['issues'], { preset: 'github-app', repositories: ['other/project'] }), schedule('ordinary'), { ...schedule('follow'), webhookTrigger: undefined, recurring: true,
      preRunHook: { command: `node gate.mjs ${url}` } }]);
    await vi.waitFor(() => expect(remote.githubEventsHealthy(url)).toBe(true));
    server.push({ batchId: 'slow-github', endpointId: 'whk-github', scheduleId: '__github_pr_watch__', omitted: 0,
      events: [{ deliveryId: 'comment', event: 'issue_comment', repository: 'example/project', number: 1, receivedAt: 1 }] });
    await vi.waitFor(() => expect(onGithubPrs).toHaveBeenCalledTimes(2));
    server.push({ batchId: 'ordinary', endpointId: server.endpoints.get('ordinary')!.id, scheduleId: 'ordinary', omitted: 0,
      events: [{ deliveryId: 'ordinary-event', event: 'issues', receivedAt: 1 }] });
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'ordinary' }));
    expect(onBatch).toHaveBeenCalledTimes(1);
    server.push({ batchId: 'fast-app', endpointId: 'whk-github', scheduleId: '__github_pr_watch__', omitted: 0,
      events: [{ deliveryId: 'issue', event: 'issues', repository: 'other/project', number: 2, receivedAt: 2 }] });
    await vi.waitFor(() => expect(onGithubBatch).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'fast-app' }));

    expect(server.frames).not.toContainEqual({ type: 'ack', batchId: 'slow-github' });
    await expect(remote.githubStatus()).resolves.toMatchObject({ login: 'example-user' });
    release();
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'slow-github' }));
  } finally { release(); remote.stop(); await server.close(); }
});

// New credentials are delivered only to main and must be persisted before reporting success.
it.each([false, true])('persists an App user grant before redirecting the browser (storage failure: %s)', async fails => {
  let input!: { state: string; codeChallenge: string; redirectUri: string };
  const grant = { userId: '12', login: 'example', accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh',
    expiresAt: 999_999_999_999_999, refreshExpiresAt: 999_999_999_999_999 };
  let saved = false;
  const attempt = await beginGithubConnect({ start: async value => {
    input = value; return { url: `https://github.com/login/oauth/authorize?state=${value.state}&code_challenge_method=S256` };
  }, complete: async () => ({ url: 'https://github.com/apps/example-app/installations/new', grant }),
    isCurrent: () => true, onConnected: async value => {
      expect(value).toEqual(grant);
      if (fails) throw new Error('storage unavailable');
      saved = true;
    } });
  try {
    const response = await fetch(`${input.redirectUri}?state=${input.state}&code=synthetic`, { redirect: 'manual' });
    expect(response.status).toBe(fails ? 400 : 303);
    expect(saved).toBe(!fails);
    const visible = JSON.stringify([...response.headers]) + await response.text();
    expect(visible).not.toContain(grant.accessToken);
    expect(visible).not.toContain(grant.refreshToken);
  } finally { attempt.close(); }
});

it.each([false, true])('negotiates App user authorization without changing the old server contract (%s)', async userAuthorization => {
  const server = new FakeServer();
  server.github = { available: true, login: 'example', endpointId: 'whk-github', repositories: [],
    userAuthorization, installUrl: 'https://github.com/apps/example-app/installations/new' };
  server.githubGrant = { userId: '12', login: 'example', accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh',
    expiresAt: 999_999_999_999_999, refreshExpiresAt: 999_999_999_999_999 };
  const baseUrl = await server.listen();
  const authorized = vi.fn(async () => {});
  const remote = new ScheduleWebhookRemote({ baseUrl: () => baseUrl, getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false, fetch, socketOptions: async () => ({}), logger: {}, onBatch: async () => {},
    onGithubAuthorized: authorized });
  try {
    await remote.sync([]);
    await remote.connectGithub();
    const { redirectUri, state } = server.githubConnect!;
    // Only the ephemeral port comes from the captured request; the test request stays on loopback.
    const port = Number(new URL(redirectUri).port);
    const callback = await fetch(`http://127.0.0.1:${port}/github/callback?state=${encodeURIComponent(state)}&code=synthetic`, { redirect: 'manual' });
    expect(callback.status).toBe(303);
    expect(server.githubCompleteBody?.includeUserToken).toBe(userAuthorization ? true : undefined);
    expect(authorized).toHaveBeenCalledTimes(userAuthorization ? 1 : 0);
    if (userAuthorization) expect(authorized).toHaveBeenCalledWith(server.githubGrant);
  } finally { remote.stop(); await server.close(); }
});

// 测试价值：
// - 防退化点：webhook-server 连续发出 omitted>0 批次时，每次都全量重刷所有覆盖 PR，曾在 35 分钟内制造
//   16 轮全量扫表放大 GitHub 限流风暴。
// - 触发条件：在真实 loopback WebSocket 上连续推送 3 批 omitted>0（含窗口内匹配单个 PR 的评论事件与无关仓库事件），
//   以及冷却窗口过期后的下一批 omitted>0。
// - 生产入口与可观察结果：ScheduleWebhookRemote.onFrame -> onGithubPrs 与 ACK 帧，断言首批执行一次全量 overflow，
//   冷却期内只刷新批次显式命中的 PR（reason='event'）且无关批次 0 次全量扫表，窗口结束后恢复全量 overflow。
// - 依赖策略：仅用同文件 FakeServer 与 Date.now spy，不等待真实 5 分钟时钟。
// - 对应规则或根因：docs/dev-rules/server-channel-review.md（突发与持续通知下的合并/节流）。
it('coalesces repeated GitHub overflow bursts within cooldown while still refreshing matched events', async () => {
  const server = new FakeServer();
  server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [] };
  const baseUrl = await server.listen();
  const urls = [12, 13, 14].map(n => `https://github.com/example/project/pull/${n}`);
  const heads = { [urls[0]!]: 'a'.repeat(40), [urls[1]!]: 'b'.repeat(40), [urls[2]!]: 'c'.repeat(40) };
  const onGithubPrs = vi.fn<(urls: string[], current: () => boolean, refresh: GithubPrRefresh) => Promise<void>>(async () => {});
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const remote = new ScheduleWebhookRemote({
    baseUrl: () => baseUrl,
    getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false,
    fetch,
    socketOptions: async () => ({}),
    logger: {},
    onBatch: async () => {},
    onGithubPrs,
    githubPrHeads: async () => heads,
  });
  const follows = urls.map(url => ({ id: url, name: 'Follow', status: 'active', recurring: true,
    preRunHook: { command: `node gate ${url}` } }) as Schedule);
  try {
    await remote.sync(follows);
    await vi.waitFor(() => expect(remote.githubEventsHealthy(urls[0]!)).toBe(true));
    onGithubPrs.mockClear();

    // 1. First overflow runs full sweep across all covered PRs and ACKs.
    server.push({
      batchId: 'ov-1', endpointId: 'whk-github', scheduleId: '__github_pr_watch__', omitted: 30,
      events: [{ deliveryId: 'd-1', event: 'check_run', repository: 'example/project', headSha: heads[urls[0]!]!, receivedAt: 1 }],
    });
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'ov-1' }));
    expect(onGithubPrs).toHaveBeenCalledTimes(1);
    expect(onGithubPrs.mock.calls[0]?.[0]).toEqual(urls);
    expect(onGithubPrs.mock.calls[0]?.[2]).toEqual({ reason: 'overflow', notify: urls });

    // 2. Second overflow 30s later carries an explicit review comment on #12: only #12 refreshes as 'event'.
    now += 30_000;
    server.push({
      batchId: 'ov-2', endpointId: 'whk-github', scheduleId: '__github_pr_watch__', omitted: 25,
      events: [{ deliveryId: 'd-2', event: 'pull_request_review_comment', repository: 'example/project', number: 12, receivedAt: 2 }],
    });
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'ov-2' }));
    expect(onGithubPrs).toHaveBeenCalledTimes(2);
    expect(onGithubPrs.mock.calls[1]?.[0]).toEqual([urls[0]]);
    expect(onGithubPrs.mock.calls[1]?.[2]).toEqual({ reason: 'event', notify: [urls[0]], reviews: [urls[0]] });

    // 3. Third overflow 60s later has only unrelated repository events: 0 immediate PR refreshes, still ACKed.
    now += 30_000;
    server.push({
      batchId: 'ov-3', endpointId: 'whk-github', scheduleId: '__github_pr_watch__', omitted: 40,
      events: [{ deliveryId: 'd-3', event: 'check_run', repository: 'unrelated/repo', headSha: 'd'.repeat(40), receivedAt: 3 }],
    });
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'ov-3' }));
    expect(onGithubPrs).toHaveBeenCalledTimes(2);

    // 4. After cooldown expires (>5m since ov-1), next overflow runs a full sweep again.
    now += 5 * 60_000;
    server.push({
      batchId: 'ov-4', endpointId: 'whk-github', scheduleId: '__github_pr_watch__', omitted: 12,
      events: [],
    });
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'ov-4' }));
    expect(onGithubPrs).toHaveBeenCalledTimes(3);
    expect(onGithubPrs.mock.calls[2]?.[0]).toEqual(urls);
    expect(onGithubPrs.mock.calls[2]?.[2]).toEqual({ reason: 'overflow', notify: urls });
  } finally {
    clock.mockRestore();
    remote.stop();
    await server.close();
  }
});

// 测试价值：
// - 防退化点：冷却期内遗漏批次已 ACK，若尾部补查绑定旧的 githubSynced，则在定时器触发前增删跟进 PR
//   会让 isCurrent() 返回 false 并静默丢弃对既有 PR 的遗漏补查。
// - 触发条件：首个 overflow 成功后，在冷却结束前收到第二个 omitted>0 批次，并在推进定时器前
//   通过 remote.sync() 增删跟进 PR 改变 githubSynced。
// - 生产入口与可观察结果：ScheduleWebhookRemote.onFrame + sync -> 尾部定时器触发 onGithubPrs，
//   断言使用最新订阅覆盖全部 PR 执行一次 reason='overflow' 补查；账号/连接变化或 pause/stop 时取消。
// - 依赖策略：真实 loopback FakeServer + Date.now spy；尾部 setTimeout 使用 fake timers，
//   直接等待 WebSocket ACK，避免 vi.waitFor 自动推进时钟，或真实 HTTP 与 80ms 定时器竞速。
// - 对应规则或根因：PR #13282 Greptile P1（订阅变化不丢弃已 ACK 的尾部补查，同时保留账号/连接边界）。
//   PR #14612 的 Windows CI 在订阅同步后的 0 次断言前已执行补查，导致预期 0 次、实际 1 次。
it.each(['add', 'remove', 'pause', 'stop', 'account', 'endpoint', 'connection'] as const)('handles a deferred trailing GitHub overflow sweep across subscription and lifecycle changes (%s)', async change => {
  const server = new FakeServer();
  server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [], prSubscriptions: true };
  const baseUrl = await server.listen();
  const initialUrls = [12, 13].map(n => `https://github.com/example/project/pull/${n}`);
  const addedUrl = 'https://github.com/example/project/pull/14';
  const allUrls = change === 'add' ? [...initialUrls, addedUrl] : change === 'remove' ? initialUrls.slice(0, 1) : initialUrls;
  const heads = { [initialUrls[0]!]: 'a'.repeat(40), [initialUrls[1]!]: 'b'.repeat(40), [addedUrl]: 'c'.repeat(40) };
  const onGithubPrs = vi.fn<(urls: string[], current: () => boolean, refresh: GithubPrRefresh) => Promise<void>>(async () => {});
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  let disconnected: (() => void) | undefined;
  const remote = new ScheduleWebhookRemote({
    baseUrl: () => baseUrl,
    getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false,
    fetch,
    socketOptions: async () => ({}),
    logger: {},
    onBatch: async () => {},
    onGithubPrs,
    githubPrHeads: async () => heads,
    onChanged: () => { if (!remote.isConnected()) disconnected?.(); },
  });
  const makeFollow = (url: string) => ({ id: url, name: 'Follow', status: 'active', recurring: true,
    preRunHook: { command: `node gate ${url}` } }) as Schedule;
  const repoPuts = () => server.requests.filter(r => r === 'PUT /api/v1/github/repositories').length;
  try {
    await remote.sync(initialUrls.map(makeFollow));
    await vi.waitFor(() => expect(remote.githubEventsHealthy(initialUrls[0]!)).toBe(true), { interval: 5 });
    onGithubPrs.mockClear();

    // 1. First overflow completes and arms the 5-minute cooldown at `now`.
    server.push({
      batchId: 'sub-ov-1', endpointId: 'whk-github', scheduleId: '__github_pr_watch__', omitted: 20,
      events: [],
    });
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'sub-ov-1' }), { interval: 5 });
    expect(onGithubPrs).toHaveBeenCalledTimes(1);
    onGithubPrs.mockClear();

    // 2. Second overflow arrives 80ms before cooldown ends: ACKed and schedules one trailing sweep.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    now += 5 * 60_000 - 80;
    const acknowledged = once(server.sockets.at(-1)!, 'message');
    server.push({
      batchId: 'sub-ov-2', endpointId: 'whk-github', scheduleId: '__github_pr_watch__', omitted: 15,
      events: [],
    });
    const [ack] = await acknowledged;
    expect(JSON.parse(String(ack))).toEqual({ type: 'ack', batchId: 'sub-ov-2' });

    // 3. Settle the subscription or lifecycle change while the trailing timer is held.
    const putsBefore = repoPuts();
    if (change === 'pause' || change === 'stop') remote[change]();
    else if (change === 'connection') {
      await new Promise<void>(resolve => {
        disconnected = resolve;
        server.sockets.at(-1)!.terminate();
      });
    } else {
      if (change === 'account') server.github.login = 'another-user';
      if (change === 'endpoint') server.github.endpointId = 'another-endpoint';
      if (change === 'account' || change === 'endpoint') await remote.refresh();
      else await remote.sync(allUrls.map(makeFollow));
      expect(repoPuts()).toBe(putsBefore + 1);
    }
    expect(onGithubPrs.mock.calls.filter(([, , refresh]) => refresh.reason === 'overflow')).toHaveLength(0);

    // 4. At the deadline use the latest subscriptions, or stay cancelled after a lifecycle change.
    now += 79;
    await vi.advanceTimersByTimeAsync(79);
    expect(onGithubPrs.mock.calls.filter(([, , refresh]) => refresh.reason === 'overflow')).toHaveLength(0);
    now += 1;
    await vi.advanceTimersByTimeAsync(1);
    const overflowCalls = onGithubPrs.mock.calls.filter(([, , refresh]) => refresh.reason === 'overflow');
    if (change === 'add' || change === 'remove') {
      expect(overflowCalls).toHaveLength(1);
      expect(overflowCalls[0]?.[0]).toEqual(allUrls);
      expect(overflowCalls[0]?.[1]()).toBe(true);
      expect(overflowCalls[0]?.[2]).toEqual({ reason: 'overflow', notify: allUrls });
    } else expect(overflowCalls).toHaveLength(0);
  } finally {
    remote.stop();
    vi.useRealTimers();
    clock.mockRestore();
    await server.close();
  }
});

function createConditionWaiter() {
  const waiters: Array<{ check: () => boolean; resolve: () => void }> = [];
  return {
    notify(): void {
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i]!.check()) {
          const [waiter] = waiters.splice(i, 1);
          waiter!.resolve();
        }
      }
    },
    waitUntil(check: () => boolean): Promise<void> {
      if (check()) return Promise.resolve();
      return new Promise<void>((resolve) => {
        waiters.push({ check, resolve });
      });
    },
  };
}

// 测试价值：
// - 防退化点：在途 reconcile 期间堆积的 sync/refresh/WS 通知不合并且绕过 backingOff，成功时制造冗余轮次、
//   首条命中 429 后会在 250ms 内连撞多次 429 并忽略服务端 Retry-After；且 PUT 批量创建遇到 429 时不中断循环继续撞墙。
// - 触发条件：1) 成功路径下卡住首条 GET /endpoints 并并发触发 5 次 sync/refresh，验证单飞合并为 1 次 trailing；
//   2) 429 路径下卡住 GET /endpoints 并用显式 onChanged barrier 确认 WS endpoints-changed/welcome 已收帧后再释放 429 + Retry-After；
//   3) 多条 webhook 首次 PUT 命中 429。
// - 生产入口与可观察结果：ScheduleWebhookRemote.sync / refresh / onFrame -> 假服务器请求计数与 logger.warn 失败次数。
// - 依赖策略：真实 loopback FakeServer + 显式 Promise barrier + vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })（零 vi.waitFor 轮询）。
// - 对应规则或根因：docs/dev-rules/server-channel-review.md & RFC 9110 §10.2.3（单飞合并 + 队列前闸门 + Retry-After 退避）。
it('coalesces burst reconciles, gates queued retries after 429, and honors RFC 9110 Retry-After', async () => {
  const server = new FakeServer();
  const baseUrl = await server.listen();
  const signals = createConditionWaiter();
  const warn = vi.fn<(message: string, meta?: Record<string, unknown>) => void>(() => { signals.notify(); });
  let holdList = false;
  let listEntered!: () => void;
  let releaseList!: () => void;
  const resetListGate = () => {
    const entered = new Promise<void>((resolve) => { listEntered = resolve; });
    const gate = new Promise<void>((resolve) => { releaseList = resolve; });
    return { entered, gate };
  };
  let listGate = resetListGate();
  let onWelcomeChanged: (() => void) | undefined;
  let fetchListAttempts = 0;
  let fetchUpsertAttempts = 0;
  const remote = new ScheduleWebhookRemote({
    baseUrl: () => baseUrl,
    getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false,
    fetch: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/v1/endpoints') && (!init?.method || init.method === 'GET')) {
        fetchListAttempts += 1;
        if (holdList) {
          holdList = false;
          listEntered();
          await listGate.gate;
        }
      }
      if (url.includes('/api/v1/endpoints/by-schedule/') && init?.method === 'PUT') {
        fetchUpsertAttempts += 1;
      }
      return fetch(input, init);
    },
    socketOptions: async () => ({}),
    logger: { warn },
    onBatch: async () => {},
    onChanged: () => {
      onWelcomeChanged?.();
      signals.notify();
    },
  });
  const listCalls = () => server.requests.filter(route => route === 'GET /api/v1/endpoints').length;
  const upsertCalls = () => server.requests.filter(route => route.startsWith('PUT /api/v1/endpoints/by-schedule/')).length;
  try {
    // 1. Prime an active connection under real timers before switching to fake timers.
    const connected = signals.waitUntil(() => remote.isConnected());
    await remote.sync([schedule('s1')]);
    await connected;
    await remote.refresh();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    // 2. Successful burst coalescing (200 OK): 5 concurrent sync/refresh calls behind 1 in-flight reload
    // must collapse into exactly 1 trailing reload (+2 total GET /endpoints, not +6) and converge to latest state.
    const callsBeforeSuccessBurst = listCalls();
    listGate = resetListGate();
    holdList = true;
    const inflightOk = remote.refresh();
    await listGate.entered;
    const successBurst = [
      remote.sync([schedule('s1'), schedule('s2')]),
      remote.sync([schedule('s1'), schedule('s2'), schedule('s3')]),
      remote.refresh({ passive: true }),
      remote.refresh(),
      remote.refresh(),
    ];
    releaseList();
    await Promise.all([inflightOk, ...successBurst]);
    expect(listCalls()).toBe(callsBeforeSuccessBurst + 2);
    expect(server.endpoints.has('s3')).toBe(true);

    // 3. Hold one in-flight reload, queue a burst of sync / passive refresh / WS notices, wait for explicit WS
    // receipt barrier (onChanged from ordered welcome frame), then release 429 Retry-After: 90.
    const callsBefore429Burst = listCalls();
    const fetchBefore429Burst = fetchListAttempts;
    warn.mockClear();
    server.rateLimit = { retryAfter: '90' };
    listGate = resetListGate();
    holdList = true;
    const inflight429 = remote.refresh();
    await listGate.entered;
    const burst = [
      remote.sync([schedule('s1'), schedule('s2'), schedule('s3'), schedule('s3b')]),
      remote.refresh({ passive: true }),
      remote.refresh({ passive: true }),
    ] as const;
    const wsReceived = new Promise<void>((resolve) => {
      onWelcomeChanged = () => {
        onWelcomeChanged = undefined;
        resolve();
      };
    });
    server.sockets.at(-1)!.send(JSON.stringify({ type: 'endpoints-changed' }));
    server.sockets.at(-1)!.send(JSON.stringify({ type: 'welcome', version: 1 }));
    await wsReceived;
    releaseList();
    const [inflightOk429, , passiveQueued1, passiveQueued2] = await Promise.all([inflight429, ...burst]);
    expect(inflightOk429).toBe(false);
    expect(passiveQueued1).toBe(false);
    expect(passiveQueued2).toBe(false);

    // Exactly 1 HTTP attempt during the burst; queued sync/refresh/WS notices must not slam 429 again.
    expect(fetchListAttempts).toBe(fetchBefore429Burst + 1);
    expect(listCalls()).toBe(callsBefore429Burst + 1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[schedule-webhook] sync failed', expect.objectContaining({ failures: 1 }));

    // 4. Before Retry-After (90s) elapses, further passive syncs/refreshes/WS notices issue 0 requests.
    await vi.advanceTimersByTimeAsync(89_000);
    await remote.sync([schedule('s1'), schedule('s2'), schedule('s3'), schedule('s3b')]);
    expect(await remote.refresh({ passive: true })).toBe(false);
    const noticeDuringBackoff = new Promise<void>((resolve) => {
      onWelcomeChanged = () => {
        onWelcomeChanged = undefined;
        resolve();
      };
    });
    server.sockets.at(-1)!.send(JSON.stringify({ type: 'endpoints-changed' }));
    server.sockets.at(-1)!.send(JSON.stringify({ type: 'welcome', version: 1 }));
    await noticeDuringBackoff;
    expect(fetchListAttempts).toBe(fetchBefore429Burst + 1);
    expect(listCalls()).toBe(callsBefore429Burst + 1);

    // 5. After Retry-After (+ upward jitter <= 12s) elapses, scheduled retry recovers and converges.
    server.rateLimit = null;
    const recovered = signals.waitUntil(() => listCalls() === callsBefore429Burst + 2 && server.endpoints.has('s3b'));
    await vi.advanceTimersByTimeAsync(20_000);
    await recovered;
    expect(listCalls()).toBe(callsBefore429Burst + 2);
    expect(server.endpoints.has('s3b')).toBe(true);

    // 6. Upsert hitting 429 aborts the remaining schedules immediately and honors Retry-After.
    const upsertsBefore = upsertCalls();
    const fetchUpsertsBefore = fetchUpsertAttempts;
    server.rateLimit = { retryAfter: '120', routes: ['PUT /api/v1/endpoints/by-schedule/s4', 'PUT /api/v1/endpoints/by-schedule/s5'] };
    await remote.sync([schedule('s1'), schedule('s2'), schedule('s3'), schedule('s3b'), schedule('s4'), schedule('s5')]);
    expect(fetchUpsertAttempts).toBe(fetchUpsertsBefore + 1);
    expect(upsertCalls()).toBe(upsertsBefore + 1);
    await vi.advanceTimersByTimeAsync(119_000);
    expect(fetchUpsertAttempts).toBe(fetchUpsertsBefore + 1);
    expect(upsertCalls()).toBe(upsertsBefore + 1);
  } finally {
    onWelcomeChanged = undefined;
    releaseList?.();
    remote.stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    await server.close();
  }
});

// 测试价值：
// - 防退化点：Retry-After 既可能是 IMF-fixdate HTTP-date，也可能是合法的长秒数（如 3600s）或极大畸形秒数；
//   忽略 HTTP-date 或截短合法 3600s 会提前撞墙，不设上限会让客户端永久卡死。
// - 触发条件：进程内 stub fetch 依次返回未来 120s 的 HTTP-date、合法 3600s、超大 999999s 与过去 HTTP-date。
// - 生产入口与可观察结果：ScheduleWebhookRemote.sync -> 假时钟推进前后 GET /api/v1/endpoints 计数与时间戳。
// - 依赖策略：进程内 Response stub + vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })（零真实网络与真实等待）。
// - 对应规则或根因：RFC 9110 §10.2.3（HTTP-date 解析 + 保留合法长延迟 + 上限保护）。
it('parses HTTP-date Retry-After headers and caps oversized values at the max retry bound', async () => {
  let nextResponse: () => Response = () => new Response(JSON.stringify({ endpoints: [] }), { status: 200 });
  const listFetches: number[] = [];
  const remote = new ScheduleWebhookRemote({
    baseUrl: () => 'https://webhook.test',
    getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false,
    fetch: async (input) => {
      if (String(input).endsWith('/api/v1/endpoints')) {
        listFetches.push(Date.now());
        return nextResponse();
      }
      if (String(input).endsWith('/api/v1/endpoints/released')) {
        return new Response(JSON.stringify({ released: [] }), { status: 200 });
      }
      if (String(input).endsWith('/api/v1/github')) {
        return new Response(JSON.stringify({ available: false }), { status: 200 });
      }
      return new Response(null, { status: 404 });
    },
    socketOptions: async () => ({}),
    logger: {},
    onBatch: async () => {},
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    const baseTime = Date.UTC(2026, 11, 7, 10, 0, 0);
    vi.setSystemTime(baseTime);
    nextResponse = () => new Response(JSON.stringify({ error: { code: 'RATE_LIMITED' } }), {
      status: 429,
      headers: {
        date: new Date(baseTime).toUTCString(),
        'retry-after': new Date(baseTime + 120_000).toUTCString(),
      },
    });
    await remote.sync([]);
    expect(listFetches).toHaveLength(1);

    // Must not retry before the 120s HTTP-date Retry-After elapses.
    await vi.advanceTimersByTimeAsync(119_000);
    expect(listFetches).toHaveLength(1);

    // Valid large Retry-After: 3600 (1 hour) must NOT be shortened to 15 minutes.
    nextResponse = () => new Response(JSON.stringify({ error: { code: 'RATE_LIMITED' } }), {
      status: 429,
      headers: { 'retry-after': '3600' },
    });
    await vi.advanceTimersByTimeAsync(16_000);
    expect(listFetches).toHaveLength(2);
    expect(listFetches[1]! - listFetches[0]!).toBeGreaterThanOrEqual(120_000);

    const beforeHour = Math.max(0, 3_600_000 - (Date.now() - listFetches[1]!) - 1_000);
    await vi.advanceTimersByTimeAsync(beforeHour);
    expect(listFetches).toHaveLength(2);

    // Oversized Retry-After (999999s) must cap at RETRY_AFTER_MAX_MS (60 minutes) rather than wedging forever.
    nextResponse = () => new Response(JSON.stringify({ error: { code: 'RATE_LIMITED' } }), {
      status: 429,
      headers: { 'retry-after': '999999' },
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(listFetches).toHaveLength(3);
    expect(listFetches[2]! - listFetches[1]!).toBeGreaterThanOrEqual(3_600_000);

    // Past HTTP-date Retry-After is clamped >= 0 and falls back to exponential backoff (never loops at 0ms).
    nextResponse = () => new Response(JSON.stringify({ error: { code: 'RATE_LIMITED' } }), {
      status: 429,
      headers: { 'retry-after': 'Thu, 01 Jan 1970 00:00:00 GMT' },
    });
    const beforeCap = Math.max(0, 3_600_000 - (Date.now() - listFetches[2]!) - 1_000);
    await vi.advanceTimersByTimeAsync(beforeCap);
    expect(listFetches).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(listFetches).toHaveLength(4);
    expect(listFetches[3]! - listFetches[2]!).toBe(3_600_000);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(listFetches).toHaveLength(4);
  } finally {
    remote.stop();
    vi.clearAllTimers();
    vi.useRealTimers();
  }
});

// 测试价值：
// - 防退化点：1) refresh() 发起前与瞬时 429/网络失败时清零 loaded 会撕毁已对账的 GitHub App 自动化准入（含 /endpoints 与 /github 429），
//   造成 batch not stored 重投风暴；2) github-app 任务每次 fire 打 passive refresh 放大限流；
//   3) 保留缓存 loaded 时不得让普通 webhook 跳过发布/释放核对，也不得让 setSecret/rotateUrl 在前置格式同步失败后对旧格式写入。
// - 触发条件：已对账状态下分别触发 /endpoints 429、/github 429、普通 webhook 释放+429、普通 webhook 改格式+PUT 503 后 setSecret/rotateUrl，
//   以及 403 封停、pause 切账号与冷启动离线积压 429。
// - 生产入口与可观察结果：ScheduleWebhookHost 全链路（真实 HTTP/WS + 落盘队列），断言 ACK、runNow、管理请求数与 fail-closed 行为。
// - 依赖策略：真实 loopback FakeServer + 临时目录 + 显式 Promise barrier + vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })（零 vi.waitFor 轮询）。
// - 对应规则或根因：docs/dev-rules/server-channel-review.md（非破坏性重拉 + 保留已对账状态 + 安全不变量）。
it('preserves reconciled GitHub automation delivery across transient 429s without breaking fail-closed invariants', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-schedule-webhook-429-'));
  const previousRoot = dirs.root;
  dirs.root = root;
  const server = new FakeServer();
  server.accountManagement = true;
  server.github = {
    available: true,
    login: 'example-user',
    endpointId: 'whk-github',
    repositories: [],
    prSubscriptions: true,
    dailyQuotaExempt: true,
    automationSubscriptions: true,
  };
  const signals = createConditionWaiter();
  const scheduler = new FakeScheduler();
  scheduler.runNow.mockImplementation(async (...[, opts]) => {
    await opts?.onRunCreated?.();
    signals.notify();
    return { runId: 'r1' };
  });
  const warn = vi.fn<(message: string, meta?: Record<string, unknown>) => void>(() => { signals.notify(); });
  let signedIn = true;
  const githubTask = {
    ...schedule('app-auto', ['issue_comment.created'], { preset: 'github-app', repositories: ['example/project'] }),
    executionMode: 'script',
    scriptConfig: { command: 'node report.mjs', capabilities: [] },
  } as Schedule;
  const ordinaryTask = schedule('ordinary-1', ['issues']);
  const ordinaryFormatTask = schedule('ordinary-2', ['issues'], { preset: 'stripe' });
  scheduler.schedules = [githubTask, ordinaryTask, ordinaryFormatTask];
  const baseUrl = await server.listen();
  const makeHost = () => new ScheduleWebhookHost(scheduler as unknown as Scheduler, { warn }, {
    onStatusChanged: () => { signals.notify(); },
    remote: {
      isSignedIn: () => signedIn,
      baseUrl: () => baseUrl,
      getAccessToken: async () => (signedIn ? 'token-1' : null),
      refreshAccessToken: async () => false,
      fetch,
      socketOptions: async () => ({}),
      logger: { warn },
    },
  });
  let host = makeHost();
  const listCalls = () => server.requests.filter(route => route === 'GET /api/v1/endpoints').length;
  try {
    // 1. Reconcile healthy baseline for GitHub App automation and ordinary webhooks under real timers.
    const baselineReady = signals.waitUntil(() =>
      host.status(githubTask)?.connected === true
      && Boolean(host.status(ordinaryTask)?.url)
      && Boolean(host.status(ordinaryFormatTask)?.url),
    );
    await host.start();
    await baselineReady;
    await host.refreshStatus();
    warn.mockClear();

    // 2. Transient 429 on /endpoints during refresh must NOT clear loaded or reject incoming GitHub automation batches.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    server.rateLimit = { retryAfter: '90' };
    await host.refreshStatus();
    expect(host.status(githubTask)?.connected).toBe(true);
    expect(host.status(githubTask)?.problem).toBeUndefined();

    const comment = {
      deliveryId: 'app-429-event',
      event: 'issue_comment',
      action: 'created',
      repository: 'example/project',
      number: 42,
      receivedAt: Date.now(),
    };
    server.push({
      batchId: 'batch-during-429',
      endpointId: 'whk-github',
      scheduleId: '__github_pr_watch__',
      omitted: 0,
      events: [comment],
    });
    await server.waitForAck('batch-during-429');
    expect(warn).not.toHaveBeenCalledWith('[schedule-webhook] batch not stored', expect.anything());
    expect(host.status(githubTask)?.received).toBe(1);

    // 3. After exiting 429 backoff, firing a github-app automation must still issue 0 management refreshes.
    const firstRun = signals.waitUntil(() => scheduler.runNow.mock.calls.length === 1);
    await vi.advanceTimersByTimeAsync(15_000);
    await firstRun;
    server.rateLimit = null;
    const listBeforeRetry = listCalls();
    const retried = signals.waitUntil(() => listCalls() > listBeforeRetry);
    // 90s Retry-After + <=12s upward jitter -> 105s guarantees timer expiry without polling.
    await vi.advanceTimersByTimeAsync(105_000);
    await retried;

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    server.push({
      batchId: 'batch-after-recovery',
      endpointId: 'whk-github',
      scheduleId: '__github_pr_watch__',
      omitted: 0,
      events: [{ ...comment, deliveryId: 'app-post-recovery-event', receivedAt: Date.now() }],
    });
    await server.waitForAck('batch-after-recovery');
    const listBeforeFire = listCalls();
    const githubCallsBeforeFire = server.requests.filter(route => route === 'GET /api/v1/github').length;
    const secondRun = signals.waitUntil(() => scheduler.runNow.mock.calls.length === 2);
    await vi.advanceTimersByTimeAsync(15_000);
    await secondRun;
    expect(listCalls()).toBe(listBeforeFire);
    expect(server.requests.filter(route => route === 'GET /api/v1/github').length).toBe(githubCallsBeforeFire);

    // 3b. Transient 429 on /api/v1/github alone (30 req/min bucket) must also preserve warm GitHub automation delivery
    // while explicit githubStatus() still rejects instead of claiming stale success.
    server.rateLimit = { retryAfter: '90', routes: ['GET /api/v1/github'] };
    await expect(host.githubStatus()).rejects.toThrow('429 RATE_LIMITED');
    expect(host.status(githubTask)?.connected).toBe(true);
    server.push({
      batchId: 'batch-during-github-429',
      endpointId: 'whk-github',
      scheduleId: '__github_pr_watch__',
      omitted: 0,
      events: [{ ...comment, deliveryId: 'app-github-429-event', receivedAt: Date.now() }],
    });
    await server.waitForAck('batch-during-github-429');
    expect(warn).not.toHaveBeenCalledWith('[schedule-webhook] batch not stored', expect.anything());
    // When the desired GitHub subscription itself changed (not yet synced), a /github 429 must fail closed.
    const widenedGithubTask = {
      ...githubTask,
      webhookTrigger: {
        ...githubTask.webhookTrigger!,
        source: { preset: 'github-app' as const, repositories: ['example/project', 'example/other'] },
      },
    } as Schedule;
    scheduler.schedules = [widenedGithubTask, ordinaryTask, ordinaryFormatTask];
    scheduler.emit('changed');
    await expect(host.githubStatus()).rejects.toThrow('429 RATE_LIMITED');
    expect(host.status(widenedGithubTask)?.connected).toBe(false);
    expect(host.status(widenedGithubTask)?.problem).toBe('failed');
    scheduler.schedules = [githubTask, ordinaryTask, ordinaryFormatTask];
    server.rateLimit = null;
    const restoredGithub = signals.waitUntil(() => host.status(githubTask)?.connected === true);
    await host.refreshStatus();
    await restoredGithub;

    // 4. Warm-cache ordinary webhook MUST NOT fire when its release check fails (/endpoints/released 503 or 429
    //    backoff skip); once recovered, server-side release drops it without ever running.
    const ordEvent = { deliveryId: 'ord-1', event: 'issues', receivedAt: Date.now() };
    server.push({
      batchId: 'ord-batch-1',
      endpointId: server.endpoints.get('ordinary-1')!.id,
      scheduleId: 'ordinary-1',
      omitted: 0,
      events: [ordEvent],
    });
    await server.waitForAck('ord-batch-1');
    // Release ordinary-1 on the server without WS notice AND fail only /endpoints/released with 503 first.
    server.endpoints.delete('ordinary-1');
    server.releases.set('ordinary-1', 'rel-99');
    warn.mockClear();
    server.failRoutes.set('GET /api/v1/endpoints/released', 503);
    const listBeforeOrdFire = listCalls();
    const releaseCheckFailed = signals.waitUntil(() =>
      warn.mock.calls.some(
        ([msg, meta]) => msg === '[schedule-webhook] sync failed' && (meta as { failures?: number })?.failures === 1,
      ),
    );
    await vi.advanceTimersByTimeAsync(15_000);
    await releaseCheckFailed;
    expect(listCalls()).toBeGreaterThan(listBeforeOrdFire);
    expect(scheduler.runNow).toHaveBeenCalledTimes(2);
    // Subsequent queue retry while still in backoff skips passive refresh (returns false) and still stays deferred.
    const listDuringBackoff = listCalls();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(listCalls()).toBe(listDuringBackoff);
    expect(scheduler.runNow).toHaveBeenCalledTimes(2);
    // Once fault clears and scheduled retry completes, ordinary-1 is observed as released and never runs.
    server.failRoutes.clear();
    const observedReleased = signals.waitUntil(() => host.status(ordinaryTask)?.problem === 'released');
    await vi.advanceTimersByTimeAsync(35_000);
    await observedReleased;
    expect(scheduler.runNow).toHaveBeenCalledTimes(2);

    // 4a. restoreEndpoint MUST reject without calling POST /restore when its prerequisite reload fails.
    server.failRoutes.set('GET /api/v1/endpoints/released', 503);
    const restoreRequestsBefore = server.requests.filter(route => route.endsWith('/restore')).length;
    await expect(host.restoreEndpoint(ordinaryTask)).rejects.toThrow('WEBHOOK_RESTORE_UNAVAILABLE');
    expect(server.requests.filter(route => route.endsWith('/restore'))).toHaveLength(restoreRequestsBefore);
    server.failRoutes.clear();
    await host.refreshStatus();

    // 4b. setSecret and rotateUrl MUST reject when prerequisite config sync fails (never mutate against stale format).
    const gitlabFormatTask = schedule('ordinary-2', ['issues'], { preset: 'gitlab' });
    scheduler.schedules = [githubTask, ordinaryTask, gitlabFormatTask];
    const ord2PutsBefore = server.requests.filter(route => route === 'PUT /api/v1/endpoints/by-schedule/ordinary-2').length;
    const warnsBeforeOrd2 = warn.mock.calls.length;
    server.failRoutes.set('PUT /api/v1/endpoints/by-schedule/ordinary-2', 503);
    const ord2PutFailed = signals.waitUntil(() =>
      server.requests.filter(route => route === 'PUT /api/v1/endpoints/by-schedule/ordinary-2').length > ord2PutsBefore
      && warn.mock.calls.length > warnsBeforeOrd2,
    );
    scheduler.emit('changed');
    await ord2PutFailed;
    const secretRequestsBefore = server.requests.filter(route => route.endsWith('/secret')).length;
    const rotateRequestsBefore = server.requests.filter(route => route.endsWith('/rotate')).length;
    await expect(host.setSecret(gitlabFormatTask)).rejects.toThrow('Webhook endpoint is not available');
    await expect(host.rotateUrl(gitlabFormatTask)).rejects.toThrow('Webhook endpoint is not available');
    expect(server.requests.filter(route => route.endsWith('/secret'))).toHaveLength(secretRequestsBefore);
    expect(server.requests.filter(route => route.endsWith('/rotate'))).toHaveLength(rotateRequestsBefore);
    server.failRoutes.clear();
    await host.refreshStatus();

    // 5. Account suspension (403 WEBHOOK_ACCOUNT_SUSPENDED) immediately revokes loaded/canDeliverGithub (fail-closed).
    server.suspended = true;
    await host.refreshStatus();
    expect(host.status(githubTask)?.connected).toBe(false);
    expect(host.status(githubTask)?.problem).toBe('failed');
    expect(host.status(ordinaryTask)?.problem).toBe('suspended');
    server.suspended = false;

    // 6. Account switch (pause) clears loaded state and previous account's 429 cooldown immediately.
    const reconnectedAfterResume = signals.waitUntil(() => host.status(githubTask)?.connected === true);
    await host.refreshStatus();
    await reconnectedAfterResume;
    server.rateLimit = { retryAfter: '120' };
    await host.refreshStatus();
    signedIn = false;
    host.authChanged(true);
    expect(host.status(githubTask)?.receiver).toBe('signed-out');
    server.rateLimit = null;
    const listBeforeNewAccount = listCalls();
    const newAccountListed = signals.waitUntil(() => listCalls() > listBeforeNewAccount);
    signedIn = true;
    host.authChanged(true);
    await newAccountListed;

    // 7. Cold-start offline disk backlog stays fail-closed when initial load fails with 429.
    await host.stop();
    const stateDir = path.join(root, 'schedule-webhooks');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify({
      endpoints: {
        'ordinary-1': {
          endpointId: 'local-ordinary-1',
          pending: [{ deliveryId: 'offline-backlog', event: 'issues', receivedAt: Date.now() - 60_000 }],
          omitted: 0,
          firstPendingAt: Date.now() - 60_000,
          received: 1,
          ignored: 0,
          receipts: { 'offline-backlog': Date.now() - 60_000 },
        },
      },
    }));
    scheduler.runNow.mockClear();
    server.rateLimit = { retryAfter: '90' };
    host = makeHost();
    await host.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(scheduler.runNow).not.toHaveBeenCalled();
    // Once 429 clears, initial load observes ordinary-1 is released and never runs the offline backlog.
    server.rateLimit = null;
    const coldObservedReleased = signals.waitUntil(() => host.status(ordinaryTask)?.problem === 'released');
    await vi.advanceTimersByTimeAsync(60_000);
    await coldObservedReleased;
    expect(scheduler.runNow).not.toHaveBeenCalled();
  } finally {
    await host.stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    await server.close();
    dirs.root = previousRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// 测试价值：
// - 防退化点：/api/v1/github（30 req/min 桶）独立返回 503 或 429 时，不得污染普通端点的退避状态而永久阻断普通 Webhook 投递，
//   也不得让后台 GitHub 重试反复重拉未变更的 /endpoints 与 /endpoints/released。
// - 触发条件：普通 Webhook 端点与 GitHub App 均已对账后，连续三轮让 /github 独立返回 503 -> 429(Retry-After:90) -> 503，
//   每轮投递一条普通 Webhook，并在退避期间新建一条普通 Webhook。
// - 生产入口与可观察结果：ScheduleWebhookHost 全链路，断言三轮普通 Webhook 全部正常核对执行、GitHub 后台重试 0 次重拉 /endpoints。
// - 依赖策略：真实 loopback FakeServer + 显式 Promise barrier + vi.useFakeTimers（零 vi.waitFor 轮询）。
// - 对应规则或根因：docs/dev-rules/server-channel-review.md（端点管理与 GitHub App 桶退避隔离）。
it('isolates /github 503/429 backoff from ordinary webhook delivery and avoids redundant /endpoints fetches', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-schedule-webhook-iso-'));
  const previousRoot = dirs.root;
  dirs.root = root;
  const server = new FakeServer();
  server.accountManagement = true;
  server.github = {
    available: true,
    login: 'example-user',
    endpointId: 'whk-github',
    repositories: [],
    prSubscriptions: true,
    dailyQuotaExempt: true,
    automationSubscriptions: true,
  };
  const signals = createConditionWaiter();
  const scheduler = new FakeScheduler();
  scheduler.runNow.mockImplementation(async (...[, opts]) => {
    await opts?.onRunCreated?.();
    signals.notify();
    return { runId: 'r1' };
  });
  const warn = vi.fn<(message: string, meta?: Record<string, unknown>) => void>(() => { signals.notify(); });
  const githubTask = {
    ...schedule('app-iso', ['issue_comment.created'], { preset: 'github-app', repositories: ['example/project'] }),
    executionMode: 'script',
    scriptConfig: { command: 'node report.mjs', capabilities: [] },
  } as Schedule;
  const ord1 = schedule('ord-r1', ['issues']);
  const ord2 = schedule('ord-r2', ['issues']);
  const ord3 = schedule('ord-r3', ['issues']);
  scheduler.schedules = [githubTask, ord1, ord2, ord3];
  const baseUrl = await server.listen();
  const host = new ScheduleWebhookHost(scheduler as unknown as Scheduler, { warn }, {
    onStatusChanged: () => { signals.notify(); },
    remote: {
      isSignedIn: () => true,
      baseUrl: () => baseUrl,
      getAccessToken: async () => 'token-1',
      refreshAccessToken: async () => false,
      fetch,
      socketOptions: async () => ({}),
      logger: { warn },
    },
  });
  const endpointListCalls = () => server.requests.filter(route => route === 'GET /api/v1/endpoints').length;
  const releasedCalls = () => server.requests.filter(route => route === 'GET /api/v1/endpoints/released').length;
  const githubCalls = () => server.requests.filter(route => route === 'GET /api/v1/github').length;
  try {
    const ready = signals.waitUntil(() =>
      host.status(githubTask)?.connected === true
      && Boolean(host.status(ord1)?.url)
      && Boolean(host.status(ord2)?.url)
      && Boolean(host.status(ord3)?.url),
    );
    await host.start();
    await ready;
    // Drain welcome's initial reconcile under real timers before injecting faults.
    await host.refreshStatus();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    // Round 1: /github returns 503 independently while /endpoints + /endpoints/released stay healthy.
    server.failRoutes.set('GET /api/v1/github', 503);
    await host.refreshStatus();
    expect(host.status(githubTask)?.problem).toBe('failed');
    expect(host.status(ord1)?.problem).toBeUndefined();

    server.push({
      batchId: 'iso-round-1',
      endpointId: server.endpoints.get('ord-r1')!.id,
      scheduleId: 'ord-r1',
      omitted: 0,
      events: [{ deliveryId: 'iso-ev-1', event: 'issues', receivedAt: Date.now() }],
    });
    await server.waitForAck('iso-round-1');
    const run1 = signals.waitUntil(() => scheduler.runNow.mock.calls.length === 1);
    await vi.advanceTimersByTimeAsync(15_000);
    await run1;
    expect(scheduler.runNow).toHaveBeenNthCalledWith(1, 'ord-r1', expect.anything());

    // Background GitHub retry #1 hits 429 Retry-After: 90 and MUST NOT re-fetch /endpoints or /endpoints/released.
    server.failRoutes.clear();
    server.rateLimit = { retryAfter: '90', routes: ['GET /api/v1/github'] };
    const listsBeforeRetry1 = endpointListCalls();
    const releasedBeforeRetry1 = releasedCalls();
    const ghBeforeRetry1 = githubCalls();
    const ghRetry1Done = signals.waitUntil(() => githubCalls() === ghBeforeRetry1 + 1);
    await vi.advanceTimersByTimeAsync(50_000);
    await ghRetry1Done;
    expect(endpointListCalls()).toBe(listsBeforeRetry1);
    expect(releasedCalls()).toBe(releasedBeforeRetry1);

    // Round 2: Inside /github's 429 Retry-After: 90 window, ordinary webhook #2 still reconciles and runs immediately.
    server.push({
      batchId: 'iso-round-2',
      endpointId: server.endpoints.get('ord-r2')!.id,
      scheduleId: 'ord-r2',
      omitted: 0,
      events: [{ deliveryId: 'iso-ev-2', event: 'issues', receivedAt: Date.now() }],
    });
    await server.waitForAck('iso-round-2');
    const run2 = signals.waitUntil(() => scheduler.runNow.mock.calls.length === 2);
    await vi.advanceTimersByTimeAsync(15_000);
    await run2;
    expect(scheduler.runNow).toHaveBeenNthCalledWith(2, 'ord-r2', expect.anything());

    // Background GitHub retry #2 (failures=2 -> up to 120s backoff, > Retry-After: 90) hits 503 again — still 0 /endpoints fetches.
    server.rateLimit = null;
    server.failRoutes.set('GET /api/v1/github', 503);
    const listsBeforeRetry2 = endpointListCalls();
    const releasedBeforeRetry2 = releasedCalls();
    const ghBeforeRetry2 = githubCalls();
    const ghRetry2Done = signals.waitUntil(() => githubCalls() === ghBeforeRetry2 + 1);
    await vi.advanceTimersByTimeAsync(110_000);
    await ghRetry2Done;
    expect(endpointListCalls()).toBe(listsBeforeRetry2);
    expect(releasedCalls()).toBe(releasedBeforeRetry2);

    // Round 3: Inside /github's 3rd failure backoff window, ordinary webhook #3 still reconciles and runs immediately.
    server.push({
      batchId: 'iso-round-3',
      endpointId: server.endpoints.get('ord-r3')!.id,
      scheduleId: 'ord-r3',
      omitted: 0,
      events: [{ deliveryId: 'iso-ev-3', event: 'issues', receivedAt: Date.now() }],
    });
    await server.waitForAck('iso-round-3');
    const run3 = signals.waitUntil(() => scheduler.runNow.mock.calls.length === 3);
    await vi.advanceTimersByTimeAsync(15_000);
    await run3;
    expect(scheduler.runNow).toHaveBeenNthCalledWith(3, 'ord-r3', expect.anything());

    // Adding a new ordinary webhook during /github backoff still provisions immediately without calling /github.
    const ord4 = schedule('ord-r4', ['issues']);
    const ghBeforeOrd4 = githubCalls();
    scheduler.schedules = [githubTask, ord1, ord2, ord3, ord4];
    const ord4Synced = signals.waitUntil(() => Boolean(host.status(ord4)?.url));
    scheduler.emit('changed');
    await ord4Synced;
    expect(server.endpoints.has('ord-r4')).toBe(true);
    expect(githubCalls()).toBe(ghBeforeOrd4);
  } finally {
    await host.stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    await server.close();
    dirs.root = previousRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// 测试价值：
// - 防退化点：429 限流窗口内在途显式 refresh() 拿到旧快照后，若期间另一设备释放端点并推 WS endpoints-changed，
//   旧实现无条件 reloadPending=false 并清 retryTimer，导致释放通知永久丢失。
// - 触发条件：在 429 Retry-After:90 窗口内发起显式 refresh()，分别卡住 GET /endpoints/released 与 GET /github，
//   期间在服务端释放端点并送达 WS endpoints-changed，随后放行旧快照响应。
// - 生产入口与可观察结果：ScheduleWebhookRemote.refresh + WS onFrame -> 自动触发补刷、problem='released'、canDeliver=false、onInvalidated 调用且不循环。
// - 依赖策略：真实 loopback FakeServer + 显式 Promise barrier + vi.useFakeTimers（零 vi.waitFor 轮询）。
// - 对应规则或根因：单调递增 reloadRequestedSeq / reloadAppliedSeq 防并发交错丢通知。
it('does not lose WS endpoints-changed release notice arriving mid-flight during explicit refresh under 429 backoff', async () => {
  const server = new FakeServer();
  server.accountManagement = true;
  server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [] };
  const baseUrl = await server.listen();
  const signals = createConditionWaiter();
  const invalidated: string[] = [];
  let holdPath: string | null = null;
  let gateEntered!: () => void;
  let releaseGate!: () => void;
  const armGate = (pathSuffix: string) => {
    holdPath = pathSuffix;
    const entered = new Promise<void>((resolve) => { gateEntered = resolve; });
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    return { entered, gate };
  };
  let activeGate: { entered: Promise<void>; gate: Promise<void> } | null = null;
  let onWelcomeFrame: (() => void) | undefined;
  const remote = new ScheduleWebhookRemote({
    baseUrl: () => baseUrl,
    getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false,
    fetch: async (input, init) => {
      const url = String(input);
      if (holdPath && url.endsWith(holdPath)) {
        // Fetch the pre-release response BEFORE pausing so the first refresh truly returns stale data.
        const response = await fetch(input, init);
        holdPath = null;
        gateEntered();
        await activeGate!.gate;
        return response;
      }
      return fetch(input, init);
    },
    socketOptions: async () => ({}),
    logger: {},
    onBatch: async () => {},
    onInvalidated: async (id) => {
      invalidated.push(id);
      signals.notify();
    },
    onChanged: () => {
      onWelcomeFrame?.();
      signals.notify();
    },
  });
  const listCalls = () => server.requests.filter(route => route === 'GET /api/v1/endpoints').length;
  const deliverEndpointsChanged = async () => {
    const received = new Promise<void>((resolve) => {
      onWelcomeFrame = () => {
        onWelcomeFrame = undefined;
        resolve();
      };
    });
    server.sockets.at(-1)!.send(JSON.stringify({ type: 'endpoints-changed' }));
    server.sockets.at(-1)!.send(JSON.stringify({ type: 'welcome', version: 1 }));
    await received;
  };
  try {
    const s1 = schedule('s-rel-1', ['issues']);
    const s2 = schedule('s-rel-2', ['issues']);
    const connected = signals.waitUntil(() => remote.isConnected() && remote.canDeliver('s-rel-1') && remote.canDeliver('s-rel-2'));
    await remote.sync([s1, s2]);
    await connected;
    // Drain welcome's initial reconcile under real timers before switching to fake timers.
    await remote.refresh();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    // Interleaving A: WS endpoints-changed arrives while GET /endpoints/released is in flight (rate limit still active).
    server.rateLimit = { retryAfter: '90', routes: ['GET /api/v1/endpoints'] };
    expect(await remote.refresh()).toBe(false);
    server.rateLimit = null;

    activeGate = armGate('/api/v1/endpoints/released');
    const explicit1 = remote.refresh();
    await activeGate.entered;
    const listsWhileHeld = listCalls();
    server.endpoints.delete('s-rel-1');
    server.releases.set('s-rel-1', 'rel-interleave-a');
    await deliverEndpointsChanged();
    // During active 429 window, WS notice did not fire a parallel HTTP read yet.
    expect(listCalls()).toBe(listsWhileHeld);

    const followUpA = signals.waitUntil(() => remote.problem('s-rel-1') === 'released');
    releaseGate();
    await explicit1;
    await followUpA;
    expect(remote.problem('s-rel-1')).toBe('released');
    expect(remote.canDeliver('s-rel-1')).toBe(false);
    expect(invalidated).toContain('s-rel-1');

    // No spurious follow-up loop after convergence.
    const listsAfterA = listCalls();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(listCalls()).toBe(listsAfterA);

    // Interleaving B: WS endpoints-changed arrives while GET /github is in flight (after stale /endpoints/released applied).
    server.rateLimit = { retryAfter: '90', routes: ['GET /api/v1/endpoints'] };
    expect(await remote.refresh()).toBe(false);
    server.rateLimit = null;

    activeGate = armGate('/api/v1/github');
    const explicit2 = remote.refresh();
    await activeGate.entered;
    server.endpoints.delete('s-rel-2');
    server.releases.set('s-rel-2', 'rel-interleave-b');
    await deliverEndpointsChanged();

    const followUpB = signals.waitUntil(() => remote.problem('s-rel-2') === 'released');
    releaseGate();
    await explicit2;
    await followUpB;
    expect(remote.problem('s-rel-2')).toBe('released');
    expect(remote.canDeliver('s-rel-2')).toBe(false);
    expect(invalidated).toContain('s-rel-2');
  } finally {
    onWelcomeFrame = undefined;
    releaseGate?.();
    remote.stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    await server.close();
  }
});

// 测试价值：
// - 防退化点：WebhookTriggerPanel 每 30 秒自动轮询状态若走显式 refresh，在收到 Retry-After:120 后仍会在 30/60/90s 强打服务器把限流窗口越推越远。
// - 触发条件：分别对 /endpoints（普通端点）与 /github（GitHub App）注入 429 Retry-After:120，随后在第 30/60/90s 调用后台自动刷新
//   refreshStatus({ respectRateLimit: true, target })，最后验证到期恢复与显式刷新不受阻塞。
// - 生产入口与可观察结果：ScheduleWebhookHost.refreshStatus -> 假服务器请求计数。
// - 依赖策略：真实 loopback FakeServer + 显式 Promise barrier + vi.useFakeTimers（零 vi.waitFor 轮询）。
// - 对应规则或根因：docs/dev-rules/server-channel-review.md（自动周期轮询遵守服务端 Retry-After，用户主动刷新立即重试）。
it('respects server Retry-After on background panel status refreshes while keeping explicit refreshes immediate', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-schedule-webhook-poll-'));
  const previousRoot = dirs.root;
  dirs.root = root;
  const server = new FakeServer();
  server.accountManagement = true;
  server.github = {
    available: true,
    login: 'example-user',
    endpointId: 'whk-github',
    repositories: [],
    automationSubscriptions: true,
  };
  const signals = createConditionWaiter();
  const scheduler = new FakeScheduler();
  const githubTask = schedule('app-poll', ['issue_comment.created'], { preset: 'github-app', repositories: ['example/project'] });
  const ordinaryTask = schedule('ord-poll', ['issues']);
  scheduler.schedules = [githubTask, ordinaryTask];
  const baseUrl = await server.listen();
  const host = new ScheduleWebhookHost(scheduler as unknown as Scheduler, {}, {
    onStatusChanged: () => { signals.notify(); },
    remote: {
      isSignedIn: () => true,
      baseUrl: () => baseUrl,
      getAccessToken: async () => 'token-1',
      refreshAccessToken: async () => false,
      fetch,
      socketOptions: async () => ({}),
      logger: {},
    },
  });
  const listCalls = () => server.requests.filter(route => route === 'GET /api/v1/endpoints').length;
  const githubCalls = () => server.requests.filter(route => route === 'GET /api/v1/github').length;
  try {
    const ready = signals.waitUntil(() =>
      host.status(githubTask)?.connected === true && Boolean(host.status(ordinaryTask)?.url),
    );
    await host.start();
    await ready;
    // Drain welcome's initial reconcile under real timers before switching to fake timers.
    await host.refreshStatus();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    // A. Ordinary endpoint 429 Retry-After: 120 -> 30s / 60s / 90s background panel polls issue 0 HTTP requests.
    server.rateLimit = { retryAfter: '120', routes: ['GET /api/v1/endpoints'] };
    await host.refreshStatus({ target: 'endpoints' });
    const listAfter429 = listCalls();
    for (let tick = 0; tick < 3; tick += 1) {
      await vi.advanceTimersByTimeAsync(30_000);
      await host.refreshStatus({ respectRateLimit: true, target: 'endpoints' });
    }
    expect(listCalls()).toBe(listAfter429);

    // After Retry-After (120s + <=12s jitter) expires, background status poll resumes normally.
    server.rateLimit = null;
    const endpointRecovered = signals.waitUntil(() => listCalls() > listAfter429);
    await vi.advanceTimersByTimeAsync(45_000);
    await endpointRecovered;
    const listAfterRecovery = listCalls();
    await host.refreshStatus({ respectRateLimit: true, target: 'endpoints' });
    expect(listCalls()).toBe(listAfterRecovery + 1);

    // B. GitHub App 429 Retry-After: 120 -> 30s / 60s / 90s background panel polls issue 0 /github and 0 /endpoints requests.
    server.rateLimit = { retryAfter: '120', routes: ['GET /api/v1/github'] };
    await host.refreshStatus({ target: 'github' });
    const ghAfter429 = githubCalls();
    const listBeforeGhPolls = listCalls();
    for (let tick = 0; tick < 3; tick += 1) {
      await vi.advanceTimersByTimeAsync(30_000);
      await host.refreshStatus({ respectRateLimit: true, target: 'github' });
    }
    expect(githubCalls()).toBe(ghAfter429);
    expect(listCalls()).toBe(listBeforeGhPolls);

    // Explicit user refresh still retries immediately even before the 120s window ends.
    server.rateLimit = null;
    await host.refreshStatus({ target: 'github' });
    expect(githubCalls()).toBe(ghAfter429 + 1);
    expect(host.status(githubTask)?.connected).toBe(true);
  } finally {
    await host.stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    await server.close();
    dirs.root = previousRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// 测试价值：
// - 防退化点：1) 普通 Webhook 投递前核对（fire -> passive refresh）在途拿到旧快照时，若期间另一设备释放地址并推送 WS endpoints-changed，
//   在补刷完成前首轮 refresh 不得返回 ok=true 放行 scheduler.runNow；
//   2) 在途请求期间把后台 GitHub 刷新与显式普通端点刷新合并到同一队列项时，显式权限不得跨桶污染 GitHub 绕过 Retry-After。
// - 触发条件：1) 生产 ScheduleWebhookHost 投递前卡住首轮 GET /endpoints/released 与次轮补刷 GET /endpoints，期间释放端点并推 WS endpoints-changed；
//   2) ScheduleWebhookRemote 卡住在途 GET /github（返回 429 Retry-After:120），同时排队后台 GitHub 刷新与显式端点刷新。
// - 生产入口与可观察结果：ScheduleWebhookHost fire() 与 ScheduleWebhookRemote.refresh()，断言 0 次误执行与 0 次跨桶限流绕过。
// - 依赖策略：真实 loopback FakeServer + 显式 Promise barrier + vi.useFakeTimers（零 vi.waitFor 轮询）。
// - 对应规则或根因：docs/dev-rules/server-channel-review.md（fail-closed 投递核对 + 桶间权限隔离）。
it('defers ordinary webhook fire while mid-flight invalidation reload is pending and prevents cross-bucket mode promotion', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-schedule-webhook-race-'));
  const previousRoot = dirs.root;
  dirs.root = root;
  const server = new FakeServer();
  server.accountManagement = true;
  server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [] };
  const baseUrl = await server.listen();
  const signals = createConditionWaiter();
  const scheduler = new FakeScheduler();
  scheduler.runNow.mockImplementation(async (...[, opts]) => {
    await opts?.onRunCreated?.();
    signals.notify();
    return { runId: 'r1' };
  });
  const ordTask = schedule('ord-race', ['issues']);
  scheduler.schedules = [ordTask];

  let holdFirstReleased = false;
  let holdFollowupEndpoints = false;
  let firstReleasedEntered!: () => void;
  let releaseFirstReleased!: () => void;
  let followupEntered!: () => void;
  let releaseFollowup!: () => void;
  const firstReleasedEnteredP = new Promise<void>((resolve) => { firstReleasedEntered = resolve; });
  const firstReleasedGateP = new Promise<void>((resolve) => { releaseFirstReleased = resolve; });
  const followupEnteredP = new Promise<void>((resolve) => { followupEntered = resolve; });
  const followupGateP = new Promise<void>((resolve) => { releaseFollowup = resolve; });
  let onStatusFrame: (() => void) | undefined;

  const host = new ScheduleWebhookHost(scheduler as unknown as Scheduler, {}, {
    onStatusChanged: () => {
      onStatusFrame?.();
      signals.notify();
    },
    remote: {
      isSignedIn: () => true,
      baseUrl: () => baseUrl,
      getAccessToken: async () => 'token-1',
      refreshAccessToken: async () => false,
      fetch: async (input, init) => {
        const url = String(input);
        if (holdFirstReleased && url.endsWith('/api/v1/endpoints/released')) {
          // Fetch stale pre-release snapshot BEFORE pausing so the first fire() refresh receives stale data.
          const response = await fetch(input, init);
          holdFirstReleased = false;
          holdFollowupEndpoints = true;
          firstReleasedEntered();
          await firstReleasedGateP;
          return response;
        }
        if (holdFollowupEndpoints && url.endsWith('/api/v1/endpoints') && (!init?.method || init.method === 'GET')) {
          holdFollowupEndpoints = false;
          followupEntered();
          await followupGateP;
        }
        return fetch(input, init);
      },
      socketOptions: async () => ({}),
      logger: {},
    },
  });

  // Separate ScheduleWebhookRemote instance for Part 2 (cross-bucket coalescing mode promotion).
  let holdGithub429 = false;
  let github429Entered!: () => void;
  let releaseGithub429!: () => void;
  const github429EnteredP = new Promise<void>((resolve) => { github429Entered = resolve; });
  const github429GateP = new Promise<void>((resolve) => { releaseGithub429 = resolve; });
  const remoteSignals = createConditionWaiter();
  const remote = new ScheduleWebhookRemote({
    baseUrl: () => baseUrl,
    getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false,
    fetch: async (input, init) => {
      const url = String(input);
      if (holdGithub429 && url.endsWith('/api/v1/github')) {
        holdGithub429 = false;
        github429Entered();
        await github429GateP;
      }
      return fetch(input, init);
    },
    socketOptions: async () => ({}),
    logger: {},
    onBatch: async () => {},
    onChanged: () => { remoteSignals.notify(); },
  });

  try {
    // Part 1: Ordinary webhook fire() MUST defer when WS endpoints-changed arrives mid-flight before follow-up completes.
    const ready = signals.waitUntil(() => Boolean(host.status(ordTask)?.url) && host.status(ordTask)?.connected === true);
    await host.start();
    await ready;
    await host.refreshStatus();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    server.push({
      batchId: 'race-ord-batch',
      endpointId: server.endpoints.get('ord-race')!.id,
      scheduleId: 'ord-race',
      omitted: 0,
      events: [{ deliveryId: 'race-ev-1', event: 'issues', receivedAt: Date.now() }],
    });
    await server.waitForAck('race-ord-batch');

    holdFirstReleased = true;
    await vi.advanceTimersByTimeAsync(15_000);
    await firstReleasedEnteredP;

    // Release endpoint on server and deliver WS endpoints-changed while first refresh is still in flight.
    server.endpoints.delete('ord-race');
    server.releases.set('ord-race', 'rel-midflight-fire');
    const noticeReceived = new Promise<void>((resolve) => {
      onStatusFrame = () => {
        onStatusFrame = undefined;
        resolve();
      };
    });
    server.sockets.at(-1)!.send(JSON.stringify({ type: 'endpoints-changed' }));
    server.sockets.at(-1)!.send(JSON.stringify({ type: 'welcome', version: 1 }));
    await noticeReceived;

    // Release stale first response while holding the owed follow-up GET /endpoints.
    releaseFirstReleased();
    await followupEnteredP;
    // Critical invariant: fire() MUST have deferred instead of running the released webhook.
    expect(scheduler.runNow).not.toHaveBeenCalled();

    // Release follow-up reload -> observes released and forgets queued event so it never executes later either.
    const observedReleased = signals.waitUntil(() => host.status(ordTask)?.problem === 'released');
    releaseFollowup();
    await observedReleased;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(scheduler.runNow).not.toHaveBeenCalled();

    // Part 2: Coalescing background GitHub refresh with explicit endpoint refresh must NOT promote GitHub to explicit.
    const remoteConnected = remoteSignals.waitUntil(() => remote.isConnected());
    await remote.sync([schedule('s-coal', ['issues'])]);
    await remoteConnected;
    await remote.refresh();
    const ghCountBefore = server.requests.filter(route => route === 'GET /api/v1/github').length;
    const epCountBefore = server.requests.filter(route => route === 'GET /api/v1/endpoints').length;
    server.rateLimit = { retryAfter: '120', routes: ['GET /api/v1/github'] };
    holdGithub429 = true;
    const activeGh = remote.refresh({ respectRateLimit: true, target: 'github' });
    await github429EnteredP;
    const queuedBgGh = remote.refresh({ respectRateLimit: true, target: 'github' });
    const queuedExplicitEp = remote.refresh({ target: 'endpoints' });
    releaseGithub429();
    const [activeOk, bgGhOk, explicitEpOk] = await Promise.all([activeGh, queuedBgGh, queuedExplicitEp]);
    expect(activeOk).toBe(false);
    expect(bgGhOk).toBe(false);
    expect(explicitEpOk).toBe(true);
    // Explicit endpoint refresh ran cleanly, while /github was hit ONLY ONCE (no 2nd call bypassing Retry-After: 120).
    expect(server.requests.filter(route => route === 'GET /api/v1/endpoints').length).toBe(epCountBefore + 1);
    expect(server.requests.filter(route => route === 'GET /api/v1/github').length).toBe(ghCountBefore + 1);
  } finally {
    onStatusFrame = undefined;
    releaseFirstReleased();
    releaseFollowup();
    releaseGithub429();
    remote.stop();
    await host.stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    await server.close();
    dirs.root = previousRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
