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

const dirs = vi.hoisted(() => ({ root: '' }));

vi.mock('electron', () => ({
  safeStorage: { isEncryptionAvailable: () => true, encryptString: Buffer.from, decryptString: String },
}));
vi.mock('../../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...parts: string[]) => path.join(dirs.root, ...parts),
}));
vi.mock('../../../plugin-oauth/identityStore.js', () => ({ oauthSecureStorageAvailable: () => true }));

import { ScheduleWebhookHost } from '../index';
import { ScheduleWebhookRemote, type ScheduleWebhookRemoteDeps } from '../remote';
import { beginGithubConnect } from '../githubConnect';
import { matchingGithubPrs, type GithubPrRefresh } from '../github';

class FakeScheduler extends EventEmitter {
  schedules: Schedule[] = [];
  dispatchEvent = vi.fn(async () => ({ runId: 'r1' }));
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
  secret?: string;
  status: 'active' | 'suspended';
  lastReceivedAt: string | null;
}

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
  upgrades = 0;
  rejectUpgrades = 0;
  endpointLimit = Infinity;
  suspended = false;
  unavailable = false;
  rateLimit: { retryAfter?: string; route?: string } | null = null;
  githubSubscriptionUnavailable = false;
  rejectDeletes = false;
  rejectUpsert = false;
  dropNextUpsertResponse = false;
  suppressWelcome = false;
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
        socket.once('error', (error: NodeJS.ErrnoException) => {
          if (error.code !== 'ECONNRESET') throw error;
        });
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.sockets.push(ws);
        ws.on('message', (raw) => this.frames.push(JSON.parse(String(raw)) as Record<string, unknown>));
        if (!this.suppressWelcome) ws.send(JSON.stringify({ type: 'welcome', version: 1 }));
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

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const route = `${req.method} ${req.url}`;
      this.requests.push(route);
      const reply = (status: number, body?: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' }).end(body === undefined ? undefined : JSON.stringify(body));
      };
      if (req.headers.authorization !== `Bearer ${this.validToken}`) return reply(401, { error: { code: 'UNAUTHORIZED' } });
      if (this.unavailable) return reply(503);
      if (this.rateLimit && (!this.rateLimit.route || this.rateLimit.route === route)) {
        res.writeHead(429, { 'content-type': 'application/json',
          ...(this.rateLimit.retryAfter ? { 'retry-after': this.rateLimit.retryAfter } : {}) });
        return res.end(JSON.stringify({ error: { code: 'RATE_LIMITED' } }));
      }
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
        if (this.githubSubscriptionUnavailable) return reply(503);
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
      await vi.waitFor(() => expect(scheduler.dispatchEvent).toHaveBeenCalledTimes(1));
      expect(scheduler.dispatchEvent.mock.calls[0]).toEqual(['app-script', expect.objectContaining({
        kind: 'webhook', webhook: { events: [comment], omitted: 0 }, onRunCreated: expect.any(Function),
      })]);
      scheduler.schedules = [{ ...task, status: 'paused' }];
      scheduler.emit('changed');
      await vi.waitFor(() => expect(server.githubSubscriptionBodies.at(-1)?.repositorySubscriptions).toEqual([]));
      server.push({ ...batch, batchId: 'paused-batch', events: [{ ...comment, deliveryId: 'paused-comment' }] });
      await vi.advanceTimersByTimeAsync(300_000);
      expect(scheduler.dispatchEvent).toHaveBeenCalledTimes(1);
    } finally { await host.stop(); vi.clearAllTimers(); vi.useRealTimers(); }
  });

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

  it('runs every App automation matched by one GitHub event with a single endpoint reload', async () => {
    server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [], automationSubscriptions: true };
    const tasks = ['suite-a', 'suite-b', 'suite-c'].map(id =>
      schedule(id, ['check_suite.completed'], { preset: 'github-app', repositories: ['example/project'] }));
    await start(tasks);
    await vi.waitFor(() => expect(tasks.every(task => host.status(task)?.connected)).toBe(true));
    const reloads = () => server.requests.filter(route => route === 'GET /api/v1/endpoints').length;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      server.push({ batchId: 'suite', endpointId: 'whk-github', scheduleId: '__github_pr_watch__', omitted: 0,
        events: [{ deliveryId: 'suite-1', event: 'check_suite', action: 'completed', repository: 'example/project', receivedAt: Date.now() }] });
      await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'suite' }));
      expect(tasks.map(task => host.status(task)?.received)).toEqual([1, 1, 1]);
      vi.setSystemTime(Date.now() + 120_000);
      const before = reloads();
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.waitFor(() => expect(scheduler.dispatchEvent).toHaveBeenCalledTimes(3));
      expect(reloads() - before).toBe(1);
      await host.refreshStatus();
      expect(reloads() - before).toBe(1);
    } finally { await host.stop(); vi.clearAllTimers(); vi.useRealTimers(); }
  });

  it('reports an expired manual address only for a known endpoint until reconciliation succeeds', async () => {
    const task = schedule('manual', [], { preset: 'github' });
    const fresh = schedule('new', [], { preset: 'github' });
    const suspended = schedule('suspended', [], { preset: 'github' });
    const released = schedule('released', [], { preset: 'github' });
    server.accountManagement = true;
    server.releases.set(released.id, 'release-1');
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      await start([task, suspended, released]);
      await vi.waitFor(() => expect(host.status(task)?.connected).toBe(true));
      await host.refreshStatus();
      const url = server.endpoints.get(task.id)!.url;
      server.endpoints.get(suspended.id)!.status = 'suspended';
      await vi.advanceTimersByTimeAsync(60_000);
      await host.refreshStatus();
      expect(host.status(suspended)?.problem).toBe('suspended');
      await vi.advanceTimersByTimeAsync(60_000);
      const firstFailure = Date.now();
      server.rateLimit = { retryAfter: '120' };
      await host.refreshStatus();
      const requests = server.requests.length;
      scheduler.schedules.push(fresh);
      scheduler.emit('changed');
      await vi.advanceTimersByTimeAsync(119_999);
      await host.refreshStatus();
      expect(server.requests).toHaveLength(requests);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(server.requests).toHaveLength(requests + 1));
      await vi.advanceTimersByTimeAsync(firstFailure + 599_999 - Date.now());
      expect(host.status(task)?.url).toBe(url);
      expect(host.status(task)?.problem).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(host.status(task)?.url).toBeUndefined();
      expect(host.status(task)?.problem).toBe('failed');
      expect(host.status(fresh)?.problem).toBeUndefined();
      expect(host.status(suspended)?.problem).toBe('suspended');
      expect(host.status(released)?.problem).toBe('released');
      server.rateLimit = null;
      await vi.advanceTimersByTimeAsync(16 * 60_000);
      await vi.waitFor(() => expect(host.status(task)?.url).toBe(url));
      expect(host.status(task)?.problem).toBeUndefined();
    } finally { await host.stop(); vi.clearAllTimers(); vi.useRealTimers(); }
  });

  it('keeps App automations deliverable through a rate-limited refresh, honors Retry-After, then reports a lasting failure', async () => {
    server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [], automationSubscriptions: true };
    const task = schedule('app-limited', ['issue_comment.created'], { preset: 'github-app', repositories: ['example/project'] });
    await start([task]);
    await vi.waitFor(() => expect(host.status(task)?.connected).toBe(true));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      batchWarning.mockClear();
      server.rateLimit = { retryAfter: '120' };
      const before = server.requests.length;
      server.sockets.at(-1)!.send(JSON.stringify({ type: 'endpoints-changed' }));
      await vi.waitFor(() => expect(batchWarning).toHaveBeenCalledWith('[schedule-webhook] sync failed',
        expect.objectContaining({ error: expect.stringContaining('429 RATE_LIMITED') })));
      expect(server.requests.length - before).toBe(1);
      expect(host.status(task)).toMatchObject({ connected: true });
      expect(host.status(task)?.problem).toBeUndefined();

      for (let index = 0; index < 4; index += 1) server.sockets.at(-1)!.send(JSON.stringify({ type: 'endpoints-changed' }));
      await host.refreshStatus();
      server.push({ batchId: 'limited', endpointId: 'whk-github', scheduleId: '__github_pr_watch__', omitted: 0,
        events: [{ deliveryId: 'limited-comment', event: 'issue_comment', action: 'created', repository: 'example/project', receivedAt: Date.now() }] });
      await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'limited' }));
      expect(host.status(task)?.received).toBe(1);
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.waitFor(() => expect(scheduler.dispatchEvent).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(100_000);
      expect(server.requests.length - before).toBe(1);
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => expect(server.requests.length - before).toBe(2));

      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(host.status(task)).toMatchObject({ connected: false, problem: 'failed' });

      server.rateLimit = null;
      await vi.advanceTimersByTimeAsync(16 * 60_000);
      await vi.waitFor(() => expect(host.status(task)?.connected).toBe(true));
      expect(host.status(task)?.problem).toBeUndefined();
    } finally { await host.stop(); vi.clearAllTimers(); vi.useRealTimers(); }
  });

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

  it('withholds the old connection until revocation succeeds and ignores its late batches', async () => {
    const original = schedule('s1');
    await start([original]);
    await host.setSecret(original);
    await vi.waitFor(() => expect(host.status(original)?.connected).toBe(true));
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

  it('preserves another instance’s address and retries cleanup of its own task after restart', async () => {
    const originalRoot = dirs.root;
    const originalTask = schedule('s1');
    await start([originalTask]);
    const { secret } = await host.setSecret(originalTask);
    const originalEndpoint = { url: host.status(originalTask)?.url, hasSecret: true };
    const originalHost = host;

    dirs.root = path.join(originalRoot, 'other-instance');
    scheduler = new FakeScheduler();
    try {
      await start([], serverUrl);
      expect(server.endpoints.get('s1')).toMatchObject(originalEndpoint);
      const otherTask = schedule('s2');
      scheduler.schedules = [otherTask];
      scheduler.emit('changed');
      await vi.waitFor(() => expect(server.endpoints.has('s2')).toBe(true));
      await host.setSecret(otherTask);
      expect(server.endpoints.get('s1')).toMatchObject(originalEndpoint);
      expect(server.endpoints.get('s1')?.secret === secret).toBe(true);
      expect(server.requests.filter((request) => request.startsWith('DELETE '))).toEqual([]);
      await host.stop();
    } finally {
      dirs.root = originalRoot;
      await originalHost.stop();
    }

    const otherEndpoint = { url: server.endpoints.get('s2')!.url, hasSecret: true };
    scheduler = new FakeScheduler();
    server.rejectDeletes = true;
    await start([], serverUrl);
    expect(server.endpoints.get('s1')).toMatchObject(originalEndpoint);
    await host.stop();
    server.rejectDeletes = false;
    await start([], serverUrl);
    expect(server.endpoints.has('s1')).toBe(false);
    expect(server.endpoints.get('s2')).toMatchObject(otherEndpoint);
    expect(server.requests.filter((request) => request.startsWith('DELETE '))).toEqual([
      'DELETE /api/v1/endpoints/whk-s1',
      'DELETE /api/v1/endpoints/whk-s1',
    ]);
  });

  it('账号释放后刷新清单并阻止重建，明确重新连接才生成新地址', async () => {
    server.accountManagement = true;
    await start([schedule('s1')]);
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.connected).toBe(true));
    expect(await host.accountOverview()).toMatchObject({ used: 1, limit: 10 });
    const otherEndpoint = { ...server.endpoints.get('s1')!, id: 'whk-s2', url: 'https://webhook.test/hooks/whk-s2', scheduleId: 's2', hasSecret: true };
    server.endpoints.set('s2', otherEndpoint);
    server.push({ batchId: 'release-batch', endpointId: 'whk-s1', scheduleId: 's1', events: [event('pending')], omitted: 0 });
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'release-batch' }));
    await host.releaseEndpoint('whk-s1');
    const saved = JSON.parse(fs.readFileSync(path.join(dirs.root, 'schedule-webhooks', 'state.json'), 'utf8'));
    expect(saved.endpoints.s1).toBeUndefined();
    expect(host.status(schedule('s1'))).toMatchObject({ problem: 'released', hasSecret: false });
    expect(host.status(schedule('s1'))?.url).toBeUndefined();
    await host.refreshStatus();
    expect(server.endpoints.has('s1')).toBe(false);
    expect(server.endpoints.get('s2')).toEqual(otherEndpoint);
    expect(server.requests.filter((request) => request.startsWith('DELETE '))).toEqual([
      'DELETE /api/v1/account/endpoints/whk-s1',
    ]);
    expect(await host.accountOverview()).toMatchObject({ used: 1 });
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

  it('保留归属未知的地址，筛选没变时不重复写入', async () => {
    const stored = { url: 'u', format: GITHUB_FORMAT, hasSecret: true, status: 'active' as const, lastReceivedAt: null };
    const unknown = { ...stored, id: 'whk-unknown', scheduleId: 'unknown', events: [] };
    server.endpoints.set('unknown', unknown);
    server.endpoints.set('s1', { ...stored, id: 'whk-s1', scheduleId: 's1', events: ['a', 'b'], format: { fields: GITHUB_FORMAT.fields, ping: GITHUB_FORMAT.ping, signature: GITHUB_FORMAT.signature, version: 1 } });
    await start([schedule('s1', ['b', 'a'])]);
    expect(server.endpoints.get('unknown')).toEqual(unknown);
    expect(server.requests.filter((route) => /^(PUT|DELETE) /.test(route))).toEqual([]);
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

  it('服务器不认发送方格式时不显示成暂时不可用', async () => {
    server.rejectUpsert = true;
    await start([schedule('s1', ['push'])]);
    await vi.waitFor(() => expect(host.status(schedule('s1'))?.problem).toBe('unsupported'));
  });

  it.each(['delete', 'disable'])('cleans up the local address and connection on %s', async (action) => {
    const task = schedule('s1');
    await start([task]);
    await vi.waitFor(() => expect(host.status(task)?.connected).toBe(true));
    scheduler.schedules = action === 'delete' ? [] : [{ ...task, webhookTrigger: undefined }];
    scheduler.emit('changed');
    await vi.waitFor(() => expect(server.endpoints.size).toBe(0));
    await vi.waitFor(() => expect(server.sockets[0]?.readyState).toBe(server.sockets[0]?.CLOSED));
  });
});

it('returns the completed GitHub snapshot even when another refresh is queued', async () => {
  const server = new FakeServer();
  server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [] };
  const baseUrl = await server.listen();
  const remote = new ScheduleWebhookRemote({ baseUrl: () => baseUrl, getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false, fetch, socketOptions: async () => ({}), logger: {}, onBatch: async () => {} });
  try {
    await remote.sync([]);
    const results = await Promise.allSettled([remote.githubStatus(), remote.githubStatus()]);
    for (const result of results) {
      expect(result.status).toBe('fulfilled');
      if (result.status === 'fulfilled') expect(result.value.login).toBe('example-user');
    }
    server.unavailable = true;
    await expect(remote.githubStatus()).rejects.toThrow('GITHUB_CONNECTION_UNAVAILABLE');
    server.unavailable = false;
    await expect(remote.githubStatus()).resolves.toMatchObject({ login: 'example-user' });
  } finally { remote.stop(); await server.close(); }
});

it('backs off failed endpoint syncs instead of retrying on every task change', async () => {
  const server = new FakeServer();
  const baseUrl = await server.listen();
  const warn = vi.fn();
  const remote = new ScheduleWebhookRemote({ baseUrl: () => baseUrl, getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false, fetch, socketOptions: async () => ({}), logger: { warn }, onBatch: async () => {} });
  const listCalls = () => server.requests.filter(route => route === 'GET /api/v1/endpoints').length;
  const waitForFailure = (failures: number) => vi.waitFor(() => {
    expect(warn).toHaveBeenLastCalledWith('[schedule-webhook] sync failed', expect.objectContaining({ failures }));
  });
  const random = vi.spyOn(Math, 'random').mockReturnValue(1);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    server.unavailable = true;
    await remote.sync([]);
    expect(listCalls()).toBe(1);
    for (let index = 0; index < 5; index += 1) await remote.sync([]);
    await remote.refresh({ passive: true });
    expect(listCalls()).toBe(1);

    await vi.advanceTimersByTimeAsync(60_000);
    await waitForFailure(2);
    expect(listCalls()).toBe(2);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(listCalls()).toBe(2);
    await vi.advanceTimersByTimeAsync(30_000);
    await waitForFailure(3);
    expect(listCalls()).toBe(3);

    server.unavailable = false;
    await remote.refresh();
    expect(listCalls()).toBe(4);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(listCalls()).toBe(4);
    await remote.sync([schedule('after-recovery')]);
    expect(listCalls()).toBe(4);
    expect(server.endpoints.has('after-recovery')).toBe(true);
    await vi.waitFor(() => expect(listCalls()).toBe(5));
    expect(remote.isConnected()).toBe(true);
    await remote.refreshIfStale();
    expect(listCalls()).toBe(5);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(listCalls()).toBe(5);
    server.unavailable = true;
    await remote.refresh();
    await waitForFailure(1);
    expect(listCalls()).toBe(6);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(listCalls()).toBe(6);
    await vi.advanceTimersByTimeAsync(1_000);
    await waitForFailure(2);
    expect(listCalls()).toBe(7);
  } finally { random.mockRestore(); remote.stop(); vi.clearAllTimers(); vi.useRealTimers(); await server.close(); }
});

it('coalesces per-run and status refreshes into one reload and reuses a fresh snapshot', async () => {
  const server = new FakeServer();
  const baseUrl = await server.listen();
  const remote = new ScheduleWebhookRemote({ baseUrl: () => baseUrl, getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false, fetch, socketOptions: async () => ({}), logger: {}, onBatch: async () => {} });
  const reloads = () => server.requests.filter(route => route === 'GET /api/v1/endpoints').length;
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    await remote.sync([schedule('s1')]);
    await vi.waitFor(() => expect(remote.isConnected()).toBe(true));
    await vi.waitFor(() => expect(reloads()).toBe(2));
    await remote.refresh();
    expect(reloads()).toBe(3);
    await Promise.all([remote.refresh({ passive: true }), remote.refresh({ passive: true }), remote.refreshIfStale()]);
    expect(reloads()).toBe(3);
    clock.mockReturnValue(now + 61_000);
    const first = remote.refresh({ passive: true });
    await vi.waitFor(() => expect(reloads()).toBe(4));
    await Promise.all([first, remote.refresh({ passive: true }), remote.refreshIfStale()]);
    expect(reloads()).toBe(4);
    await Promise.all([remote.refresh(), remote.refresh(), remote.refresh({ passive: true })]);
    expect(reloads()).toBe(5);
    expect(remote.canDeliver('s1')).toBe(true);
  } finally { clock.mockRestore(); remote.stop(); await server.close(); }
});

it('honors a rate limit discovered after a follow-up refresh has already been queued', async () => {
  const server = new FakeServer();
  const baseUrl = await server.listen();
  let finish!: (response: Response) => void;
  const limitedResponse = new Promise<Response>(resolve => { finish = resolve; });
  const request = vi.fn(fetch);
  const remote = new ScheduleWebhookRemote({ baseUrl: () => baseUrl, getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false, fetch: request, socketOptions: async () => ({}), logger: {}, onBatch: async () => {} });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    await remote.sync([]);
    request.mockClear();
    request.mockReturnValueOnce(limitedResponse);
    const first = remote.refresh();
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    const queued = remote.refresh();
    finish(new Response(null, { status: 429, headers: { 'retry-after': '120' } }));
    await Promise.all([first, queued]);
    expect(request).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(119_000);
    expect(request).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(server.requests.filter(route => route === 'GET /api/v1/endpoints')).toHaveLength(2));
  } finally { remote.stop(); vi.clearAllTimers(); vi.useRealTimers(); await server.close(); }
});

it('stops the endpoint sync on a rate-limited upsert and retries the pending writes after Retry-After', async () => {
  const server = new FakeServer();
  const baseUrl = await server.listen();
  const remote = new ScheduleWebhookRemote({ baseUrl: () => baseUrl, getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false, fetch, socketOptions: async () => ({}), logger: {}, onBatch: async () => {} });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    const limitedRoute = 'PUT /api/v1/endpoints/by-schedule/first';
    server.rateLimit = { retryAfter: '120', route: limitedRoute };
    await remote.sync([schedule('first'), schedule('second')]);
    expect(server.requests.at(-1)).toBe(limitedRoute);
    expect(server.endpoints.size).toBe(0);
    const requests = server.requests.length;
    server.rateLimit = null;
    await vi.advanceTimersByTimeAsync(119_000);
    expect(server.requests).toHaveLength(requests);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect([...server.endpoints.keys()]).toEqual(['first', 'second']));
  } finally { remote.stop(); vi.clearAllTimers(); vi.useRealTimers(); await server.close(); }
});

it('cancels the receiver retry and ignores refreshes after its connection is replaced', async () => {
  const server = new FakeServer();
  const baseUrl = await server.listen();
  const remote = new ScheduleWebhookRemote({ baseUrl: () => baseUrl, getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false, fetch, socketOptions: async () => ({}), logger: {}, onBatch: async () => {} });
  const existing = schedule('existing');
  const pending = schedule('pending');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    await remote.sync([existing]);
    await vi.waitFor(() => expect(remote.isConnected()).toBe(true));
    const limitedRoute = 'PUT /api/v1/endpoints/by-schedule/pending';
    server.rateLimit = { retryAfter: '120', route: limitedRoute };
    await remote.sync([existing, pending]);
    expect(server.requests.at(-1)).toBe(limitedRoute);
    server.rateLimit = null;
    server.sockets[0]?.close(4409, 'replaced');
    await vi.waitFor(() => expect(remote.isConnected()).toBe(false));

    const requests = [...server.requests];
    await vi.advanceTimersByTimeAsync(120_000);
    await remote.refresh();
    await remote.sync([pending]);
    expect(server.requests).toEqual(requests);
    expect([...server.endpoints.keys()]).toEqual([existing.id]);
  } finally { remote.stop(); vi.clearAllTimers(); vi.useRealTimers(); await server.close(); }
});

it.each(['PUT', 'DELETE'])('does not dispatch reconciliation %s after replacement during token lookup', async method => {
  const server = new FakeServer();
  const baseUrl = await server.listen();
  const getAccessToken = vi.fn(async () => 'token-1');
  const remote = new ScheduleWebhookRemote({ baseUrl: () => baseUrl, getAccessToken,
    refreshAccessToken: async () => false, fetch, socketOptions: async () => ({}), logger: {}, onBatch: async () => {} });
  const existing = schedule('existing');
  const changing = schedule('changing');
  const original = method === 'PUT' ? [existing] : [existing, changing];
  const next = method === 'PUT' ? [existing, changing] : [existing];
  const lookupStarted = Promise.withResolvers<void>();
  const token = Promise.withResolvers<string>();
  try {
    await remote.sync(original);
    await vi.waitFor(() => expect(remote.isConnected()).toBe(true));
    const requests = [...server.requests];
    getAccessToken.mockResolvedValueOnce('token-1').mockImplementationOnce(() => {
      lookupStarted.resolve();
      return token.promise;
    });
    const reconciling = remote.sync(next);
    await lookupStarted.promise;
    server.sockets[0]?.close(4409, 'replaced');
    await vi.waitFor(() => expect(remote.isConnected()).toBe(false));
    token.resolve('token-1');
    await reconciling;

    expect(server.requests).toEqual(requests);
    expect([...server.endpoints.keys()]).toEqual(original.map(entry => entry.id));
  } finally { token.resolve('token-1'); remote.stop(); await server.close(); }
});

it.each(['PUT', 'DELETE'])('does not dispatch reconciliation %s after replacement during proxy resolution', async method => {
  const server = new FakeServer();
  const baseUrl = await server.listen();
  const proxyResolving = Promise.withResolvers<void>();
  const proxyResolved = Promise.withResolvers<void>();
  let holdWrites = false;
  const proxiedFetch: ScheduleWebhookRemoteDeps['fetch'] = async (input, init, beforeDispatch) => {
    if (holdWrites && (init?.method === 'PUT' || init?.method === 'DELETE')) {
      holdWrites = false;
      proxyResolving.resolve();
      await proxyResolved.promise;
    }
    beforeDispatch?.();
    return fetch(input, init);
  };
  const remote = new ScheduleWebhookRemote({ baseUrl: () => baseUrl, getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false, fetch: proxiedFetch, socketOptions: async () => ({}), logger: {}, onBatch: async () => {} });
  const existing = schedule('existing');
  const changing = schedule('changing');
  const original = method === 'PUT' ? [existing] : [existing, changing];
  const next = method === 'PUT' ? [existing, changing] : [existing];
  try {
    await remote.sync(original);
    await vi.waitFor(() => expect(remote.isConnected()).toBe(true));
    const requests = [...server.requests];
    holdWrites = true;
    const reconciling = remote.sync(next);
    await proxyResolving.promise;
    server.sockets[0]?.close(4409, 'replaced');
    await vi.waitFor(() => expect(remote.isConnected()).toBe(false));
    proxyResolved.resolve();
    await reconciling;

    expect(server.requests).toEqual(requests);
    expect([...server.endpoints.keys()]).toEqual(original.map(entry => entry.id));
  } finally { proxyResolved.resolve(); remote.stop(); await server.close(); }
});

it.each(['PUT', 'DELETE'])('keeps the delivery grace period expired until endpoint %s succeeds', async method => {
  const server = new FakeServer();
  const baseUrl = await server.listen();
  const existing = schedule('existing');
  const changing = schedule('changing');
  const writing = vi.fn();
  let writeResponse: Promise<Response> | undefined;
  const remote = new ScheduleWebhookRemote({ baseUrl: () => baseUrl, getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false, fetch: (input, init) => {
      if (writeResponse && init?.method === method) {
        writing();
        return writeResponse;
      }
      return fetch(input, init);
    }, socketOptions: async () => ({}), logger: {}, onBatch: async () => {} });
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  let finishWrite!: (response: Response) => void;
  try {
    await remote.sync(method === 'PUT' ? [existing] : [existing, changing]);
    await vi.waitFor(() => expect(remote.isConnected()).toBe(true));
    await remote.refresh();
    writeResponse = Promise.resolve(new Response(null, { status: 503 }));
    await remote.sync(method === 'PUT' ? [existing, changing] : [existing]);
    expect(remote.canDeliver(existing.id)).toBe(true);
    clock.mockReturnValue(now + 5 * 60_000);
    await remote.refresh();
    expect(remote.canDeliver(existing.id)).toBe(true);
    clock.mockReturnValue(now + 10 * 60_000);
    expect(remote.canDeliver(existing.id)).toBe(false);
    writing.mockClear();
    writeResponse = new Promise(resolve => { finishWrite = resolve; });
    const refresh = remote.refresh();
    await vi.waitFor(() => expect(writing).toHaveBeenCalledOnce());
    expect(remote.canDeliver(existing.id)).toBe(false);
    finishWrite(new Response(null, { status: 503 }));
    await refresh;
    expect(remote.canDeliver(existing.id)).toBe(false);
    writeResponse = undefined;
    await remote.refresh();
    expect(remote.canDeliver(existing.id)).toBe(true);
    expect(server.endpoints.has(changing.id)).toBe(method === 'PUT');
  } finally {
    finishWrite?.(new Response(null, { status: 503 }));
    clock.mockRestore();
    remote.stop();
    await server.close();
  }
});

it('expires the delivery grace period across repeated failed GitHub subscription writes', async () => {
  const server = new FakeServer();
  server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [], automationSubscriptions: true };
  const baseUrl = await server.listen();
  const remote = new ScheduleWebhookRemote({ baseUrl: () => baseUrl, getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false, fetch, socketOptions: async () => ({}), logger: {}, onBatch: async () => {} });
  const existing = schedule('existing', ['push'], { preset: 'github-app', repositories: ['example/project'] });
  const added = schedule('added', ['push'], { preset: 'github-app', repositories: ['example/other'] });
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    await remote.sync([existing]);
    await vi.waitFor(() => expect(remote.isConnected()).toBe(true));
    await remote.refresh();
    expect(remote.canDeliverGithub(existing.id)).toBe(true);
    server.githubSubscriptionUnavailable = true;
    await remote.sync([existing, added]);
    expect(remote.canDeliverGithub(existing.id)).toBe(true);
    clock.mockReturnValue(now + 5 * 60_000);
    await remote.refresh();
    expect(remote.canDeliverGithub(existing.id)).toBe(true);
    clock.mockReturnValue(now + 10 * 60_000);
    await remote.refresh();
    expect(remote.canDeliverGithub(existing.id)).toBe(false);
    server.githubSubscriptionUnavailable = false;
    await remote.refresh();
    expect(remote.canDeliverGithub(existing.id)).toBe(true);
    expect(remote.canDeliverGithub(added.id)).toBe(true);
  } finally { clock.mockRestore(); remote.stop(); await server.close(); }
});

it('backs off repeated GitHub sync failures instead of retrying every minute', async () => {
  const server = new FakeServer();
  server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [] };
  const baseUrl = await server.listen();
  const warn = vi.fn();
  const remote = new ScheduleWebhookRemote({ baseUrl: () => baseUrl, getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false, fetch, socketOptions: async () => ({}), logger: { warn }, onBatch: async () => {} });
  const githubReads = () => server.requests.filter(route => route === 'GET /api/v1/github').length;
  const random = vi.spyOn(Math, 'random').mockReturnValue(1);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    server.githubUnavailable = true;
    await remote.sync([]);
    expect(githubReads()).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(githubReads()).toBe(2));
    await vi.advanceTimersByTimeAsync(119_000);
    expect(githubReads()).toBe(2);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(githubReads()).toBe(3));
    expect(warn).toHaveBeenLastCalledWith('[schedule-webhook] GitHub sync failed', expect.objectContaining({ failures: 3 }));
    server.githubUnavailable = false;
    await vi.advanceTimersByTimeAsync(240_000);
    await vi.waitFor(() => expect(githubReads()).toBe(4));
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(githubReads()).toBe(4);
  } finally { random.mockRestore(); remote.stop(); vi.clearAllTimers(); vi.useRealTimers(); await server.close(); }
});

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
    await remote.sync([follow]);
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

    const workflow = batch('workflow', 0);
    workflow.events[0]!.event = 'workflow_run';
    server.push(workflow);
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'workflow' }));
    expect(onGithubPrs.mock.calls.at(-1)?.[0]).toEqual([urls[0]]);
    expect(onGithubPrs.mock.calls.at(-1)?.[2]).toEqual({ reason: 'event', notify: [] });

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
    expect(remote.githubEventsHealthy(url)).toBe(false);
    server.sockets.at(-1)!.ping();
    await vi.waitFor(() => expect(remote.githubEventsHealthy(url)).toBe(true));
    expect(server.requests.filter(route => route === 'PUT /api/v1/github/repositories')).toHaveLength(registrations);
    server.github.unavailable = ['example/project'];
    await remote.refresh();
    expect(remote.githubEventsHealthy(url)).toBe(false);
  } finally { clock.mockRestore(); remote.stop(); await server.close(); }
});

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
    await remote.sync([{ ...follow(1), lastFiredAt: 100, lastFinishedAt: 120, nextFireAt: 420 } as Schedule]);
    expect(server.requests).toHaveLength(requestsAfterExplicitRefresh);
    await remote.sync([follow(2)]);
    expect(server.githubSubscriptionBodies).toHaveLength(count + 1);
  } finally { remote.stop(); await server.close(); }
});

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
      const port = Number(new URL(redirectUri).port);
      const callback = await fetch(`http://127.0.0.1:${port}/github/callback?state=${encodeURIComponent(state)}&code=synthetic`, { redirect: 'manual' });
      expect(callback.headers.get('location')).toBe(installUrl);
    } else {
      await expect(remote.installGithub()).resolves.toBe(installUrl);
    }
    await remote.refresh();
    let registrations = outcome.endsWith('oauth') ? 2 : 1;
    expect(server.githubSubscriptionBodies).toHaveLength(registrations);
    if (outcome.startsWith('early-')) {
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
    const port = Number(new URL(redirectUri).port);
    const callback = await fetch(`http://127.0.0.1:${port}/github/callback?state=${encodeURIComponent(state)}&code=synthetic`, { redirect: 'manual' });
    expect(callback.status).toBe(303);
    expect(server.githubCompleteBody?.includeUserToken).toBe(userAuthorization ? true : undefined);
    expect(authorized).toHaveBeenCalledTimes(userAuthorization ? 1 : 0);
    if (userAuthorization) expect(authorized).toHaveBeenCalledWith(server.githubGrant);
  } finally { remote.stop(); await server.close(); }
});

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

    server.push({
      batchId: 'ov-1', endpointId: 'whk-github', scheduleId: '__github_pr_watch__', omitted: 30,
      events: [{ deliveryId: 'd-1', event: 'check_run', repository: 'example/project', headSha: heads[urls[0]!]!, receivedAt: 1 }],
    });
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'ov-1' }));
    expect(onGithubPrs).toHaveBeenCalledTimes(1);
    expect(onGithubPrs.mock.calls[0]?.[0]).toEqual(urls);
    expect(onGithubPrs.mock.calls[0]?.[2]).toEqual({ reason: 'overflow', notify: urls });

    now += 30_000;
    server.push({
      batchId: 'ov-2', endpointId: 'whk-github', scheduleId: '__github_pr_watch__', omitted: 25,
      events: [{ deliveryId: 'd-2', event: 'pull_request_review_comment', repository: 'example/project', number: 12, receivedAt: 2 }],
    });
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'ov-2' }));
    expect(onGithubPrs).toHaveBeenCalledTimes(2);
    expect(onGithubPrs.mock.calls[1]?.[0]).toEqual([urls[0]]);
    expect(onGithubPrs.mock.calls[1]?.[2]).toEqual({ reason: 'event', notify: [urls[0]], reviews: [urls[0]] });

    now += 30_000;
    server.push({
      batchId: 'ov-3', endpointId: 'whk-github', scheduleId: '__github_pr_watch__', omitted: 40,
      events: [{ deliveryId: 'd-3', event: 'check_run', repository: 'unrelated/repo', headSha: 'd'.repeat(40), receivedAt: 3 }],
    });
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'ov-3' }));
    expect(onGithubPrs).toHaveBeenCalledTimes(2);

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

    server.push({
      batchId: 'sub-ov-1', endpointId: 'whk-github', scheduleId: '__github_pr_watch__', omitted: 20,
      events: [],
    });
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'sub-ov-1' }), { interval: 5 });
    expect(onGithubPrs).toHaveBeenCalledTimes(1);
    onGithubPrs.mockClear();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    now += 5 * 60_000 - 80;
    const acknowledged = once(server.sockets.at(-1)!, 'message');
    server.push({
      batchId: 'sub-ov-2', endpointId: 'whk-github', scheduleId: '__github_pr_watch__', omitted: 15,
      events: [],
    });
    const [ack] = await acknowledged;
    expect(JSON.parse(String(ack))).toEqual({ type: 'ack', batchId: 'sub-ov-2' });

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

it('notifies onChanged when reconnect GitHub PR verification makes delivery healthy', async () => {
  const server = new FakeServer();
  server.github = { available: true, login: 'example-user', endpointId: 'whk-github', repositories: [] };
  const baseUrl = await server.listen();
  const prUrl = 'https://github.com/example/project/pull/99';
  const verifyGate = Promise.withResolvers<void>();
  const verifyStarted = Promise.withResolvers<void>();
  const healthyObservations: boolean[] = [];
  let remote!: ScheduleWebhookRemote;
  remote = new ScheduleWebhookRemote({
    baseUrl: () => baseUrl,
    getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false,
    fetch,
    socketOptions: async () => ({}),
    logger: {},
    onBatch: async () => {},
    onGithubPrs: async () => {
      verifyStarted.resolve();
      await verifyGate.promise;
    },
    onChanged: () => {
      healthyObservations.push(remote.githubEventsHealthy(prUrl));
    },
  });
  const follow = {
    id: 'follow-99',
    name: 'Follow PR #99',
    status: 'active',
    recurring: true,
    manual: false,
    preRunHook: { command: `node gate.mjs ${prUrl}` },
  } as Schedule;
  try {
    await remote.sync([follow]);
    await verifyStarted.promise;
    expect(remote.githubEventsHealthy(prUrl)).toBe(false);
    healthyObservations.length = 0;

    verifyGate.resolve();
    await vi.waitFor(() => expect(healthyObservations).toContain(true), { interval: 5 });
    expect(remote.githubEventsHealthy(prUrl)).toBe(true);
  } finally {
    verifyGate.resolve();
    remote.stop();
    await server.close();
  }
});

it('terminates a silent half-open socket, reconnects, and delivers events on the new connection', async () => {
  const server = new FakeServer();
  const baseUrl = await server.listen();
  const batches: unknown[] = [];
  const connectedStates: boolean[] = [];
  const warn = vi.fn();
  let remote!: ScheduleWebhookRemote;
  remote = new ScheduleWebhookRemote({
    baseUrl: () => baseUrl,
    getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false,
    fetch,
    socketOptions: async () => ({}),
    logger: { warn },
    onBatch: async (batch) => { batches.push(batch); },
    onChanged: () => { connectedStates.push(remote.isConnected()); },
  });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  try {
    await remote.sync([schedule('s1')]);
    await vi.waitFor(() => expect(remote.isConnected()).toBe(true));
    expect(server.upgrades).toBe(1);
    const firstSocket = server.sockets[0]!;
    const firstClosed = once(firstSocket, 'close');
    connectedStates.length = 0;

    await vi.advanceTimersByTimeAsync(120_000);
    expect(connectedStates).toContain(false);
    expect(remote.isConnected()).toBe(false);
    await firstClosed;

    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(server.upgrades).toBe(2));
    await vi.waitFor(() => expect(remote.isConnected()).toBe(true));

    server.push({
      batchId: 'after-stale-reconnect',
      endpointId: 'whk-s1',
      scheduleId: 's1',
      omitted: 0,
      events: [{ deliveryId: 'd-stale-1', event: 'issues', receivedAt: Date.now() }],
    });
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'after-stale-reconnect' }));
    expect(batches).toHaveLength(1);
  } finally {
    remote.stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    await server.close();
  }
});

it('terminates an opened socket that never receives welcome and reconnects', async () => {
  const server = new FakeServer();
  server.suppressWelcome = true;
  const baseUrl = await server.listen();
  const remote = new ScheduleWebhookRemote({
    baseUrl: () => baseUrl,
    getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false,
    fetch,
    socketOptions: async () => ({}),
    logger: {},
    onBatch: async () => {},
  });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  try {
    await remote.sync([schedule('s1')]);
    await vi.waitFor(() => expect(server.upgrades).toBe(1));
    await vi.waitFor(() => expect(server.sockets).toHaveLength(1));
    expect(remote.isConnected()).toBe(false);
    const firstClosed = once(server.sockets[0]!, 'close');

    server.suppressWelcome = false;
    await vi.advanceTimersByTimeAsync(120_000);
    await firstClosed;

    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(server.upgrades).toBe(2));
    await vi.waitFor(() => expect(remote.isConnected()).toBe(true));
  } finally {
    remote.stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    await server.close();
  }
});

it('keeps a healthy socket connected across periodic server heartbeats without false disconnects', async () => {
  const server = new FakeServer();
  const baseUrl = await server.listen();
  const remote = new ScheduleWebhookRemote({
    baseUrl: () => baseUrl,
    getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false,
    fetch,
    socketOptions: async () => ({}),
    logger: {},
    onBatch: async () => {},
  });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  try {
    await remote.sync([schedule('s1')]);
    await vi.waitFor(() => expect(remote.isConnected()).toBe(true));
    const socket = server.sockets[0]!;

    for (let tick = 0; tick < 10; tick += 1) {
      await vi.advanceTimersByTimeAsync(30_000);
      const pong = once(socket, 'pong');
      socket.ping();
      await pong;
    }

    expect(remote.isConnected()).toBe(true);
    expect(server.upgrades).toBe(1);
  } finally {
    remote.stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    await server.close();
  }
});

it('clears the liveness watchdog on pause and stop without triggering reconnects', async () => {
  const server = new FakeServer();
  const baseUrl = await server.listen();
  const warn = vi.fn();
  const remote = new ScheduleWebhookRemote({
    baseUrl: () => baseUrl,
    getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false,
    fetch,
    socketOptions: async () => ({}),
    logger: { warn },
    onBatch: async () => {},
  });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  try {
    await remote.sync([schedule('s1')]);
    await vi.waitFor(() => expect(remote.isConnected()).toBe(true));
    remote.pause();
    expect(remote.isConnected()).toBe(false);

    await vi.advanceTimersByTimeAsync(180_000);
    expect(server.upgrades).toBe(1);
    expect(warn).not.toHaveBeenCalled();

    await remote.sync([schedule('s1')]);
    await vi.waitFor(() => expect(remote.isConnected()).toBe(true));
    expect(server.upgrades).toBe(2);
    remote.stop();
    expect(remote.isConnected()).toBe(false);

    await vi.advanceTimersByTimeAsync(180_000);
    expect(server.upgrades).toBe(2);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    remote.stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    await server.close();
  }
});

it('immediately reconnects a stale socket on checkConnectionHealth after system wake and ignores healthy sockets', async () => {
  const server = new FakeServer();
  const baseUrl = await server.listen();
  const batches: unknown[] = [];
  const remote = new ScheduleWebhookRemote({
    baseUrl: () => baseUrl,
    getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false,
    fetch,
    socketOptions: async () => ({}),
    logger: {},
    onBatch: async (batch) => { batches.push(batch); },
  });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  try {
    await remote.sync([schedule('s1')]);
    await vi.waitFor(() => expect(remote.isConnected()).toBe(true));
    expect(server.upgrades).toBe(1);
    const firstSocket = server.sockets[0]!;
    const firstClosed = once(firstSocket, 'close');

    vi.setSystemTime(Date.now() + 10_000);
    remote.checkConnectionHealth();
    expect(remote.isConnected()).toBe(true);
    expect(server.upgrades).toBe(1);

    vi.setSystemTime(Date.now() + 85_000);
    remote.checkConnectionHealth();
    expect(remote.isConnected()).toBe(false);
    await firstClosed;

    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(server.upgrades).toBe(2));
    await vi.waitFor(() => expect(remote.isConnected()).toBe(true));

    server.push({
      batchId: 'after-wake-reconnect',
      endpointId: 'whk-s1',
      scheduleId: 's1',
      omitted: 0,
      events: [{ deliveryId: 'd-wake-1', event: 'issues', receivedAt: Date.now() }],
    });
    await vi.waitFor(() => expect(server.frames).toContainEqual({ type: 'ack', batchId: 'after-wake-reconnect' }));
    expect(batches).toHaveLength(1);
  } finally {
    remote.stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    await server.close();
  }
});

it('recovers stale detection after a backward wall-clock jump', async () => {
  const server = new FakeServer();
  const baseUrl = await server.listen();
  const remote = new ScheduleWebhookRemote({
    baseUrl: () => baseUrl,
    getAccessToken: async () => 'token-1',
    refreshAccessToken: async () => false,
    fetch,
    socketOptions: async () => ({}),
    logger: {},
    onBatch: async () => {},
  });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  try {
    await remote.sync([schedule('s1')]);
    await vi.waitFor(() => expect(remote.isConnected()).toBe(true));
    const firstClosed = once(server.sockets[0]!, 'close');

    vi.setSystemTime(Date.now() - 3_600_000);
    remote.checkConnectionHealth();
    expect(remote.isConnected()).toBe(true);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(remote.isConnected()).toBe(false);
    await firstClosed;

    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(server.upgrades).toBe(2));
    await vi.waitFor(() => expect(remote.isConnected()).toBe(true));
  } finally {
    remote.stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    await server.close();
  }
});
