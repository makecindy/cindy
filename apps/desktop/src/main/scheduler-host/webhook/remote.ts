import { retryAfterDeadline } from '@cindy/auth-client';
import type { GithubUserGrant } from '../../git-context/githubAppAuthorization.js';
import { followedGithubPrs, GITHUB_WATCH_SCHEDULE, matchingGithubPrs, type GithubAppStatus, type GithubPrRefresh } from './github';
/**
 * 自动化任务 Webhook 的服务器通道：地址和密钥走 webhook-server，事件经 Desktop 主动拨出的
 * 长连接送达，本机不开端口。合同见 cindy-server 仓 docs/webhook-server.md。
 */
import { connectionBackoffDelayMs } from '@cindy/im/connection-retry';
import {
  isManagedWebhookSource,
  parseWebhookFormat,
  resolveScheduleWebhookFormat,
  type Schedule,
  type ScheduleWebhookEvent,
  type WebhookFormat,
} from '@cindy/maker-scheduler';
import WebSocket, { type ClientOptions } from 'ws';
import { beginGithubConnect } from './githubConnect';
import type { WebhookAccountOverview } from '../../../shared/webhookAccount';

const CLOSE_TOKEN_EXPIRED = 4401;
const CLOSE_ACCOUNT_SUSPENDED = 4403;
const CLOSE_REPLACED = 4409;

/** 服务器偶发错误或账号被封停，都不值得频繁重试。 */
const RECONCILE_RETRY_MS = 60_000;
/**
 * 同步连续失败时按 1、2、4…分钟退避，最长 15 分钟（带 20% 抖动，避免同一故障下所有客户端
 * 同时回来）。服务器持续 500 时，固定 60 秒重试叠加任务变化触发的同步，一台机器 6 小时
 * 打了 659 次失败请求。
 */
const RECONCILE_RETRY_MAX_MS = 15 * 60_000;
/** Upper sanity cap for RFC 9110 Retry-After (honors valid delays such as 3600s without wedging on malformed values). */
const RETRY_AFTER_MAX_MS = 60 * 60_000;
// The existing server pings every 30s. A quiet repository is healthy; a silent socket is not.
const SOCKET_HEALTH_MS = 70_000;
/** Coalesce repeated webhook-server overflow batches into at most one full PR sweep per window. */
const GITHUB_OVERFLOW_COOLDOWN_MS = 5 * 60_000;

export interface RemoteEndpointView {
  id: string;
  url: string;
  scheduleId: string;
  events: string[];
  /** 服务器上保存的发送方格式；存储损坏时为 null。 */
  format: WebhookFormat | null;
  /** 签名地址是否有和当前格式匹配的密钥。 */
  hasSecret: boolean;
  status: 'active' | 'suspended';
  lastReceivedAt: string | null;
  scheduleName?: string | null;
  deviceName?: string | null;
}

/** 本机希望服务器上的地址是什么样。format 为 null 表示本机认不出发送方，保留服务器上的格式。 */
interface WantedEndpoint {
  identity: string;
  events: readonly string[];
  format: WebhookFormat | null;
  scheduleName: string;
  deviceName?: string;
}

export interface RemoteWebhookBatch {
  batchId?: string;
  endpointId: string;
  scheduleId: string;
  events: ScheduleWebhookEvent[];
  omitted: number;
}

export type RemoteEndpointProblem = 'limit' | 'failed' | 'unsupported' | 'released';

/** 账号今天的 Webhook 接收次数已用完。 */
export interface RemoteWebhookQuota {
  limit: number;
  /** 恢复时刻（毫秒）。 */
  resetAt: number;
}

export interface ScheduleWebhookRemoteDeps {
  onGithubAuthorized?(grant: GithubUserGrant): Promise<void>;
  onGithubDisconnected?(): Promise<void>;
  onGithubBatch?(batch: RemoteWebhookBatch, isCurrent: () => boolean): Promise<void>;
  onGithubPrs?(urls: string[], isCurrent: () => boolean, refresh: GithubPrRefresh): Promise<void>;
  githubPrHeads?(urls: readonly string[]): Promise<Readonly<Record<string, string>>>;
  /** 空字符串表示当前环境没有部署 webhook-server。 */
  baseUrl(): string;
  getAccessToken(): Promise<string | null>;
  refreshAccessToken(): Promise<boolean>;
  fetch: typeof fetch;
  socketOptions(url: string): Promise<Pick<ClientOptions, 'agent'>>;
  /** 落盘后才 resolve：resolve 后才 ack，服务器据此删除暂存。 */
  onBatch(batch: RemoteWebhookBatch): Promise<void>;
  /** 地址或连接状态变化，让界面重新读取。 */
  onChanged?(): void;
  /** 每个恢复时刻只通知一次；重连时服务器重发不会重复触发。 */
  onQuotaExhausted?(quota: RemoteWebhookQuota): void;
  logger: { warn?: (message: string, meta?: Record<string, unknown>) => void };
  deviceName?(): string;
  /** Discard queued events after release or a local trigger identity change. */
  onInvalidated?(scheduleId: string): Promise<void>;
  /** Owner-scoped local trigger identities; never URLs or secrets. */
  identityStore?: {
    load(): Record<string, string>;
    save(identities: Record<string, string>): void;
  };
}

class RemoteRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    readonly retryAfterMs?: number,
  ) {
    super(`webhook-server request failed: ${status}${code ? ` ${code}` : ''}`);
  }
}

type ReconcileMode = 'passive' | 'notice' | 'explicit';
type ReconcileTarget = 'all' | 'endpoints' | 'github';

const RECONCILE_MODE_RANK: Record<ReconcileMode, number> = {
  passive: 0,
  notice: 1,
  explicit: 2,
};

function mergeReconcileMode(a: ReconcileMode | null, b: ReconcileMode | null): ReconcileMode | null {
  if (a === null) return b;
  if (b === null) return a;
  return RECONCILE_MODE_RANK[b] > RECONCILE_MODE_RANK[a] ? b : a;
}

interface ReconcileOutcome {
  /** True only when endpoint reconciliation succeeded AND no newer invalidation is pending. */
  ok: boolean;
  /** True when the endpoint phase itself completed without network/auth error (even if superseded mid-flight). */
  endpointSucceeded: boolean;
  githubOk: boolean;
  githubError: unknown;
}

interface QueuedReconcile {
  generation: number;
  endpointMode: ReconcileMode | null;
  githubMode: ReconcileMode | null;
  skipIfUnchanged: boolean;
  promise: Promise<ReconcileOutcome>;
}

/**
 * Isolated per-bucket backoff and Retry-After state.
 * `/api/v1/endpoints*` (60 req/min) and `/api/v1/github*` (30 req/min) have independent server
 * limits and failure domains, so a fault or 429 on one lane must never block or amplify the other.
 */
class BackoffLane {
  private failures = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timerDueAt = 0;
  private notBeforeAt = 0;
  private rateLimitedUntil = 0;

  recordFailure(
    options: {
      retryAfterMs?: number;
      enforceBackoff?: boolean;
      rateLimited?: boolean;
    },
    onDue: () => void,
  ): number {
    this.failures += 1;
    this.schedule(options, onDue);
    return this.failures;
  }

  schedule(
    options: {
      retryAfterMs?: number;
      enforceBackoff?: boolean;
      rateLimited?: boolean;
    },
    onDue: () => void,
  ): void {
    const now = Date.now();
    const backoffDelayMs = this.failures > 0
      ? connectionBackoffDelayMs(this.failures - 1, { baseMs: RECONCILE_RETRY_MS, maxMs: RECONCILE_RETRY_MAX_MS })
      : RECONCILE_RETRY_MS;
    const retryAfterMs = options.retryAfterMs;
    const retryAfterFloorMs = retryAfterMs !== undefined && retryAfterMs > 0
      ? Math.min(
          RETRY_AFTER_MAX_MS,
          retryAfterMs + Math.round(Math.min(retryAfterMs, RECONCILE_RETRY_MS) * 0.2 * Math.random()),
        )
      : 0;
    const delayMs = Math.max(backoffDelayMs, retryAfterFloorMs);
    const targetAt = now + delayMs;
    if (options.enforceBackoff) {
      this.notBeforeAt = Math.max(this.notBeforeAt, targetAt);
    }
    if (options.rateLimited || (retryAfterMs !== undefined && retryAfterMs > 0)) {
      this.rateLimitedUntil = Math.max(this.rateLimitedUntil, targetAt);
      this.notBeforeAt = Math.max(this.notBeforeAt, targetAt);
    }
    if (this.timer) {
      if (targetAt <= this.timerDueAt) return;
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.armTimer(targetAt, onDue);
  }

  ensureRateLimitTimer(onDue: () => void): void {
    if (!this.timer && this.rateLimitedUntil > Date.now()) {
      this.armTimer(this.rateLimitedUntil, onDue);
    }
  }

  private armTimer(dueAt: number, onDue: () => void): void {
    const now = Date.now();
    const clampedDueAt = Math.min(dueAt, now + RETRY_AFTER_MAX_MS);
    const delayMs = Math.min(RECONCILE_RETRY_MAX_MS, Math.max(0, clampedDueAt - now));
    this.timerDueAt = clampedDueAt;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.timerDueAt = 0;
      const currentNow = Date.now();
      const targetAt = Math.min(
        Math.max(this.notBeforeAt, this.rateLimitedUntil),
        currentNow + RETRY_AFTER_MAX_MS,
      );
      if (targetAt > currentNow) {
        if (this.notBeforeAt > 0) this.notBeforeAt = Math.min(this.notBeforeAt, targetAt);
        if (this.rateLimitedUntil > 0) this.rateLimitedUntil = Math.min(this.rateLimitedUntil, targetAt);
        this.armTimer(targetAt, onDue);
        return;
      }
      this.notBeforeAt = 0;
      this.rateLimitedUntil = 0;
      onDue();
    }, delayMs);
    this.timer.unref?.();
  }

  /** 同步已连续失败且重试计时器在等，或退避窗口尚未到期：此时的被动同步请求只会再撞一次同样的故障。 */
  isBackingOff(now = Date.now()): boolean {
    return (this.failures > 0 && this.timer !== null) || now < this.notBeforeAt || now < this.rateLimitedUntil;
  }

  isRateLimited(now = Date.now()): boolean {
    return now < this.rateLimitedUntil;
  }

  reset(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.timerDueAt = 0;
    this.notBeforeAt = 0;
    this.rateLimitedUntil = 0;
    this.failures = 0;
  }
}

function parseRetryAfterMs(response: Pick<Response, 'headers'>): number | undefined {
  const raw = response.headers.get('retry-after')?.trim();
  if (!raw) return undefined;
  if (/^\d+$/u.test(raw)) {
    const delay = Number(raw) * 1000;
    return Number.isFinite(delay) ? Math.min(RETRY_AFTER_MAX_MS, delay) : RETRY_AFTER_MAX_MS;
  }
  const deadline = retryAfterDeadline(response);
  if (deadline === undefined) return undefined;
  return Math.min(RETRY_AFTER_MAX_MS, Math.max(0, deadline - Date.now()));
}

function buildGithubSubscription(
  state: GithubAppStatus,
  githubPrsSnapshot: readonly string[],
  githubAutomationsSnapshot: ReadonlyMap<string, Schedule>,
): {
  subscription: {
    repositories: string[];
    pullRequests?: { repository: string; number: number }[];
    repositorySubscriptions?: string[];
  };
  key: string;
} {
  const prs = [...new Set(githubPrsSnapshot.map(url => url.toLowerCase()))].sort().map(url => ({
    repository: url.split('/').slice(3, 5).join('/'), number: Number(url.split('/')[6]),
  }));
  const repositorySubscriptions = state.automationSubscriptions
    ? [...new Set([...githubAutomationsSnapshot.values()].flatMap(schedule => {
      const source = schedule.webhookTrigger?.source;
      return source?.preset === 'github-app' ? source.repositories.map(repo => repo.toLowerCase()) : [];
    }))].sort() : [];
  const repositories = [...new Set([...prs.map(pr => pr.repository), ...repositorySubscriptions])];
  // Capability negotiation keeps old servers working. Above the precise-list
  // bound retain repository delivery, rather than silently omitting follows.
  const subscription = {
    repositories,
    ...(state.prSubscriptions && prs.length <= 1_000 ? { pullRequests: prs } : {}),
    ...(state.automationSubscriptions ? { repositorySubscriptions } : {}),
  };
  return {
    subscription,
    key: JSON.stringify([state.login, state.endpointId, subscription]),
  };
}

const sameEvents = (a: readonly string[], b: readonly string[]): boolean =>
  [...a].sort().join('\n') === [...b].sort().join('\n');

/** 两边都按同一份校验规整后再比较，键的顺序不影响结果。 */
const sameFormat = (a: unknown, b: WebhookFormat): boolean =>
  JSON.stringify(parseWebhookFormat(a)) === JSON.stringify(parseWebhookFormat(b));

function computeEndpointSyncKey(wanted: ReadonlyMap<string, WantedEndpoint>): string {
  const endpoints = [...wanted.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, item]) => [
      id,
      item.identity,
      [...item.events].sort(),
      item.format ? parseWebhookFormat(item.format) : null,
      item.scheduleName,
      item.deviceName ?? null,
    ]);
  return JSON.stringify(endpoints);
}

function computeGithubSyncKey(
  githubPrs: readonly string[],
  githubAutomations: ReadonlyMap<string, Schedule>,
): string {
  const prs = [...new Set(githubPrs.map((url) => url.toLowerCase()))].sort();
  const automations = [...githubAutomations.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, schedule]) => {
      const trigger = schedule.webhookTrigger;
      const repos = trigger?.source?.preset === 'github-app'
        ? [...new Set(trigger.source.repositories.map((repo) => repo.toLowerCase()))].sort()
        : [];
      const events = [...new Set(trigger?.events ?? [])].sort();
      return [id, trigger?.endpointId ?? '', repos, events];
    });
  return JSON.stringify([prs, automations]);
}

function parseEvent(value: unknown): ScheduleWebhookEvent | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.deliveryId !== 'string' || typeof raw.event !== 'string' || typeof raw.receivedAt !== 'number') return null;
  const text = (key: 'action' | 'repository' | 'sender' | 'headSha' | 'conclusion') =>
    typeof raw[key] === 'string' ? { [key]: raw[key] as string } : {};
  return {
    deliveryId: raw.deliveryId,
    event: raw.event,
    receivedAt: raw.receivedAt,
    ...text('action'),
    ...text('repository'),
    ...text('sender'),
    ...text('headSha'),
    ...text('conclusion'),
    ...(Number.isSafeInteger(raw.number) ? { number: raw.number as number } : {}),
  };
}

function parseBatch(frame: Record<string, unknown>): (RemoteWebhookBatch & { batchId: string }) | null {
  const { batchId, endpointId, scheduleId, events, omitted } = frame;
  if (typeof batchId !== 'string' || typeof endpointId !== 'string' || typeof scheduleId !== 'string' || !Array.isArray(events)) return null;
  const parsed = events.map(parseEvent);
  if (parsed.some((event) => event === null)) return null;
  return {
    batchId,
    endpointId,
    scheduleId,
    events: parsed as ScheduleWebhookEvent[],
    omitted: typeof omitted === 'number' && omitted > 0 ? omitted : 0,
  };
}

export class ScheduleWebhookRemote {
  private githubPrs: string[] = [];
  private github: GithubAppStatus = { available: false };
  private githubSynced = '';
  private endpointSyncKey = '';
  private githubSyncKey = '';
  private pendingReconciles = 0;
  private githubInstallPending = false;
  private githubError: unknown = null;
  private readonly githubVerified = new Set<string>();
  private githubBatchFailed = false;
  private lastGithubOverflowAt = 0;
  private githubOverflowTimer: ReturnType<typeof setTimeout> | null = null;
  private githubAutomations = new Map<string, Schedule>();
  private closeGithubConnect: (() => void) | undefined;
  private githubConnectAttempt = 0;
  private lastSocketActivity = 0;
  private wanted = new Map<string, WantedEndpoint>();
  private readonly views = new Map<string, RemoteEndpointView>();
  private readonly problems = new Map<string, RemoteEndpointProblem>();
  private loaded = false;
  private reloadRequestedSeq = 0;
  private reloadAppliedSeq = 0;
  private queuedReconcile: QueuedReconcile | null = null;
  private generation = 0;
  private readonly releases = new Map<string, string>();
  private running = false;
  private suspended = false;
  private replaced = false;
  private exhausted: RemoteWebhookQuota | null = null;
  private work: Promise<void> = Promise.resolve();
  private githubWork: Promise<void> = Promise.resolve();
  private githubRecoveryQueued = false;
  private githubCheckedAt = 0;
  private githubHealthQueued = false;
  private socket: WebSocket | null = null;
  private connecting = false;
  private connected = false;
  private attempt = 0;
  private refreshedAfterRejection = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly endpointBackoff = new BackoffLane();
  private readonly githubBackoff = new BackoffLane();
  private identities: Map<string, string>;

  constructor(private readonly deps: ScheduleWebhookRemoteDeps) {
    this.identities = new Map(Object.entries(deps.identityStore?.load() ?? {}));
  }

  private rememberIdentity(scheduleId: string, identity: string | undefined): void {
    if (this.identities.get(scheduleId) === identity) return;
    const next = new Map(this.identities);
    if (identity === undefined) next.delete(scheduleId);
    else next.set(scheduleId, identity);
    this.deps.identityStore?.save(Object.fromEntries(next));
    this.identities = next;
  }

  private needsReload(): boolean {
    return this.reloadAppliedSeq < this.reloadRequestedSeq;
  }

  private markReloadRequested(): number {
    this.reloadRequestedSeq += 1;
    this.endpointSyncKey = '';
    return this.reloadRequestedSeq;
  }

  private onEndpointRetryDue(): void {
    if (!this.running) return;
    const target: ReconcileTarget = !this.loaded
      || (this.githubSyncKey === '' && !this.githubBackoff.isBackingOff())
      ? 'all'
      : 'endpoints';
    void this.requestReconcile({ mode: 'passive', target }).catch(() => undefined);
  }

  private onGithubRetryDue(): void {
    if (!this.running) return;
    void this.requestReconcile({ mode: 'passive', target: 'github' }).catch(() => undefined);
  }

  /** 同步“哪些任务需要接收”。登录后调用；未登录时调用也安全。 */
  sync(schedules: readonly Schedule[]): Promise<void> {
    const githubPrs = followedGithubPrs(schedules);
    const githubAutomations = new Map(schedules.filter(schedule => schedule.status === 'active'
      && schedule.webhookTrigger?.source?.preset === 'github-app'
      && (schedule.expireAt === undefined || schedule.expireAt > Date.now())).map(schedule => [schedule.id, schedule]));
    const wanted = new Map<string, WantedEndpoint>();
    for (const schedule of schedules) {
      const trigger = schedule.webhookTrigger;
      // Managed sources (GitHub App, plugin events) have no per-task server address.
      if (isManagedWebhookSource(trigger?.source)) continue;
      if (trigger) wanted.set(schedule.id, {
        identity: trigger.endpointId,
        events: trigger.events ?? [], format: resolveScheduleWebhookFormat(trigger.source),
        // eslint-disable-next-line no-control-regex -- Strip control characters from display names.
        scheduleName: schedule.name.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200),
        // eslint-disable-next-line no-control-regex -- Same display-name sanitization for devices.
        deviceName: this.deps.deviceName?.().replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200),
      });
    }
    const nextEndpointKey = computeEndpointSyncKey(wanted);
    const nextGithubKey = computeGithubSyncKey(githubPrs, githubAutomations);
    this.githubPrs = githubPrs;
    this.githubAutomations = githubAutomations;
    this.wanted = wanted;
    const needEndpoints = !this.loaded
      || this.needsReload()
      || this.suspended
      || this.replaced
      || this.pendingReconciles > 0
      || nextEndpointKey !== this.endpointSyncKey;
    const needGithub = !this.loaded
      || this.githubInstallPending
      || Boolean(this.githubError)
      || this.pendingReconciles > 0
      || nextGithubKey !== this.githubSyncKey;
    if (this.running && !needEndpoints && !needGithub) {
      return this.work;
    }
    if (this.running) {
      // 退避期间任务变化不再立刻请求对应故障通道：上面已记下最新的期望状态，到点的重试按它同步。
      // 仅对未退避的独立通道放行，避免 /github 故障拖死普通端点同步（反之亦然）。
      const canRunEndpoints = needEndpoints && !this.endpointBackoff.isBackingOff();
      const canRunGithub = needGithub && !this.githubBackoff.isBackingOff()
        && (this.loaded || !this.endpointBackoff.isBackingOff());
      if (!canRunEndpoints && !canRunGithub) return this.work;
      const target: ReconcileTarget = canRunEndpoints && canRunGithub
        ? 'all'
        : canRunEndpoints
          ? 'endpoints'
          : 'github';
      return this.requestReconcile({ mode: 'passive', target, skipIfUnchanged: true }).then(() => undefined);
    }
    this.running = true;
    return this.requestReconcile({ mode: 'passive', target: 'all', skipIfUnchanged: true }).then(() => undefined);
  }

  /** 退出登录或换账号：断开连接、丢弃账号相关的缓存，任务配置不动。 */
  pause(): void {
    this.closeGithubConnect?.();
    this.closeGithubConnect = undefined;
    this.githubWork = Promise.resolve();
    this.githubRecoveryQueued = false;
    this.githubCheckedAt = 0;
    this.githubHealthQueued = false;
    this.generation += 1;
    this.running = false;
    this.loaded = false;
    this.reloadRequestedSeq = 0;
    this.reloadAppliedSeq = 0;
    this.queuedReconcile = null;
    this.endpointSyncKey = '';
    this.githubSyncKey = '';
    this.suspended = false;
    this.replaced = false;
    this.exhausted = null;
    this.views.clear();
    this.github = { available: false };
    this.githubError = null;
    this.githubSynced = '';
    this.githubInstallPending = false;
    this.problems.clear();
    this.releases.clear();
    this.clearTimers();
    this.closeSocket();
    this.deps.onChanged?.();
  }

  stop(): void {
    this.pause();
    this.wanted = new Map();
  }

  isConnected(): boolean {
    return this.connected;
  }

  githubEventsHealthy(url: string): boolean {
    return this.running && this.loaded && this.connected && !this.suspended && !this.replaced
      && !this.githubError && !this.githubBatchFailed && this.github.deliveryHealthy !== false
      && Date.now() - this.githubCheckedAt < 90_000
      && (!this.quota() || this.github.dailyQuotaExempt === true)
      && Date.now() - this.lastSocketActivity < SOCKET_HEALTH_MS
      && this.githubVerified.has(url.toLowerCase())
      && this.coveredGithubPrs().some(pr => pr.toLowerCase() === url.toLowerCase());
  }

  private coveredGithubPrs(): string[] {
    if (!this.github.available || !this.github.login || !this.github.endpointId) return [];
    const repositories = new Set(this.github.repositories?.map(repo => repo.toLowerCase()));
    const unavailable = new Set(this.github.unavailable?.map(repo => repo.toLowerCase()));
    return this.githubPrs.filter(url => {
      const repository = url.split('/').slice(3, 5).join('/').toLowerCase();
      return repositories.has(repository) && !unavailable.has(repository);
    });
  }

  canDeliver(scheduleId: string): boolean {
    if (this.githubAutomations.has(scheduleId)) return this.canDeliverGithub(scheduleId);
    return this.running && this.loaded && this.views.has(scheduleId) && !this.releases.has(scheduleId)
      && this.wanted.has(scheduleId) && this.identities.get(scheduleId) === this.wanted.get(scheduleId)?.identity;
  }

  canDeliverGithub(scheduleId: string): boolean {
    const source = this.githubAutomations.get(scheduleId)?.webhookTrigger?.source;
    return source?.preset === 'github-app' && this.running && this.loaded && !this.suspended
      && !this.githubError && this.github.automationSubscriptions === true && !!this.github.login && !!this.github.endpointId
      && source.repositories.every(repo => this.github.repositories?.some(value => value.toLowerCase() === repo.toLowerCase())
        && !this.github.unavailable?.some(value => value.toLowerCase() === repo.toLowerCase()));
  }

  view(scheduleId: string): RemoteEndpointView | undefined {
    return this.canDeliver(scheduleId) ? this.views.get(scheduleId) : undefined;
  }

  problem(scheduleId: string): RemoteEndpointProblem | undefined {
    if (this.githubAutomations.has(scheduleId)) return this.canDeliverGithub(scheduleId) ? undefined : 'failed';
    return this.problems.get(scheduleId);
  }

  isSuspended(): boolean {
    return this.suspended;
  }

  async githubStatus(): Promise<GithubAppStatus> {
    const generation = this.generation;
    if (!this.deps.baseUrl() || !(await this.deps.getAccessToken())) return { available: false };
    if (generation !== this.generation) throw new Error('WEBHOOK_ACCOUNT_CHANGED');
    this.pendingReconciles += 1;
    return this.enqueue(async () => {
      // Complete the explicit installation flow when its UI returns. Background
      // refreshes must not consume this invalidation before installation finishes.
      const installation = this.githubInstallPending;
      this.githubInstallPending = false;
      if (installation) this.githubSynced = '';
      try {
        this.markReloadRequested();
        const reconciled = await this.reconcile({ endpointMode: 'explicit', githubMode: 'explicit' });
        if (generation !== this.generation) throw new Error('WEBHOOK_ACCOUNT_CHANGED');
        if (reconciled.githubError) throw reconciled.githubError;
        if (this.githubError) throw this.githubError;
        if (this.running && (!reconciled.endpointSucceeded || !this.loaded)) throw new Error('GITHUB_CONNECTION_UNAVAILABLE');
        // A successful read can still precede the user's GitHub grant. Keep the
        // explicit recheck until the requested repositories are accessible.
        if (installation && this.github.unavailable?.length) this.githubInstallPending = true;
        // Capture this refresh's result before the next queued refresh runs.
        return this.github;
      } catch (error) {
        if (installation && generation === this.generation) this.githubInstallPending = true;
        throw error;
      }
    }).finally(() => {
      this.pendingReconciles = Math.max(0, this.pendingReconciles - 1);
    });
  }

  async installGithub(): Promise<string | undefined> {
    const { installUrl } = await this.githubStatus();
    if (installUrl) this.githubInstallPending = true;
    return installUrl;
  }

  async connectGithub(): Promise<string> {
    this.closeGithubConnect?.();
    const attemptId = ++this.githubConnectAttempt;
    const baseUrl = this.deps.baseUrl();
    const generation = this.generation;
    const status = await this.githubStatus();
    if (generation !== this.generation || attemptId !== this.githubConnectAttempt) throw new Error('GITHUB_CONNECT_CANCELLED');
    const includeUserToken = Boolean(status.userAuthorization && this.deps.onGithubAuthorized);
    const attempt = await beginGithubConnect({
      start: input => this.request('POST', '/github/connect', input),
      complete: input => this.request('POST', '/github/connect/complete', { ...input, ...(includeUserToken ? { includeUserToken: true } : {}) }),
      isCurrent: () => baseUrl === this.deps.baseUrl() && generation === this.generation && attemptId === this.githubConnectAttempt && this.running,
      onConnected: async grant => {
        if (includeUserToken) {
          if (!grant) throw new Error('GITHUB_USER_AUTHORIZATION_MISSING');
          await this.deps.onGithubAuthorized!(grant);
        }
        // OAuth completes before the browser proceeds to repository installation.
        this.githubInstallPending = true;
        this.githubSynced = '';
        void this.refresh().catch(() => undefined);
      },
    });
    this.closeGithubConnect = attempt.close;
    return attempt.url;
  }

  async disconnectGithub(): Promise<void> {
    this.githubConnectAttempt++;
    this.closeGithubConnect?.();
    this.closeGithubConnect = undefined;
    await this.request('DELETE', '/github');
    await this.deps.onGithubDisconnected?.();
    this.github = { available: true, login: null, userAuthorization: this.github.userAuthorization };
    this.githubSynced = '';
    this.githubSyncKey = '';
    this.githubBackoff.reset();
    this.githubInstallPending = false;
    this.githubVerified.clear();
    this.clearGithubOverflowState();
    this.updateConnection();
  }

  /** Returns a grant, `{recovery}` (rotated but unverified; caller must keep it), or null when expired. */
  async refreshGithubAuthorization(credential: { refreshToken: string } | { recovery: string }): Promise<GithubUserGrant | { recovery: string } | null> {
    try { return await this.request('POST', '/github/user-token/refresh', credential); }
    catch (error) {
      if (error instanceof RemoteRequestError && error.status === 400 && error.code === 'GITHUB_AUTHORIZATION_EXPIRED') return null;
      throw new Error('GITHUB_AUTHORIZATION_REFRESH_FAILED');
    }
  }

  private async syncGithub(
    githubPrsSnapshot: readonly string[],
    githubAutomationsSnapshot: ReadonlyMap<string, Schedule>,
  ): Promise<void> {
    const state = await this.request<GithubAppStatus>('GET', '/github').catch(error => {
      if (error instanceof RemoteRequestError && error.status === 404) return { available: false } as GithubAppStatus;
      throw error;
    });
    if (state.login !== this.github.login || state.endpointId !== this.github.endpointId) {
      this.githubVerified.clear();
      this.clearGithubOverflowState();
    }
    if (this.github.login && (state.login !== this.github.login || state.endpointId !== this.github.endpointId)) {
      for (const id of githubAutomationsSnapshot.keys()) await this.deps.onInvalidated?.(id);
    }
    this.github = state;
    this.githubCheckedAt = Date.now();
    this.githubError = null;
    if (!state.available || !state.login) { this.githubSynced = ''; return; }
    const { subscription, key } = buildGithubSubscription(state, githubPrsSnapshot, githubAutomationsSnapshot);
    if (key !== this.githubSynced) {
      this.github = await this.request<GithubAppStatus>('PUT', '/github/repositories', subscription);
      this.githubSynced = JSON.stringify([this.github.login, this.github.endpointId, subscription]);
    }
    // Recovery uses the GitHub lane. A slow GitHub read cannot block ordinary
    // Webhook admission, configuration refreshes or event-triggered script tasks.
    if (!this.githubRecoveryQueued && this.connected && this.coveredGithubPrs().some(url => !this.githubVerified.has(url.toLowerCase()))) {
      this.githubRecoveryQueued = true;
      const generation = this.generation;
      void this.enqueueGithub(() => this.recoverGithubPrs()).catch(error => {
        if (generation !== this.generation) return;
        this.deps.logger.warn?.('[schedule-webhook] GitHub status recovery failed', { error: String(error) });
        this.githubBackoff.schedule({ enforceBackoff: false }, () => this.onGithubRetryDue());
      }).finally(() => {
        if (generation !== this.generation) return;
        this.githubRecoveryQueued = false;
        if (this.running && this.coveredGithubPrs().some(url => !this.githubVerified.has(url.toLowerCase()))) {
          this.githubBackoff.schedule({ enforceBackoff: false }, () => this.onGithubRetryDue());
        }
      });
    }
  }

  private async recoverGithubPrs(): Promise<void> {
    const socket = this.socket;
    if (!this.connected || !socket) return;
    const covered = this.coveredGithubPrs();
    const coveredKeys = new Set(covered.map(url => url.toLowerCase()));
    for (const url of this.githubVerified) if (!coveredKeys.has(url)) this.githubVerified.delete(url);
    const missing = covered.filter(url => !this.githubVerified.has(url.toLowerCase()));
    if (!missing.length) return;
    const isCurrent = this.githubGuard(socket);
    if (!this.deps.onGithubPrs) throw new Error('GITHUB_RECEIVER_UNAVAILABLE');
    await this.deps.onGithubPrs(missing, isCurrent, { reason: 'reconnect', notify: missing });
    if (isCurrent()) for (const url of missing) this.githubVerified.add(url.toLowerCase());
  }

  private refreshGithubHealth(): void {
    if (!this.running || !this.github.login || this.githubHealthQueued
      || this.endpointBackoff.isBackingOff() || this.githubBackoff.isBackingOff()
      || Date.now() - this.githubCheckedAt < 60_000) return;
    const generation = this.generation;
    this.githubHealthQueued = true;
    // Reuse server pings: one cached status read per minute, without re-registering
    // subscriptions or calling GitHub. A stale response cannot suppress fallback.
    void this.requestReconcile({ mode: 'passive', target: 'github' }).catch(() => undefined).finally(() => {
      if (generation === this.generation) this.githubHealthQueued = false;
    });
  }

  async accountOverview(): Promise<WebhookAccountOverview> {
    try {
      return await this.request('GET', '/account/endpoints');
    } catch (error) {
      if (error instanceof RemoteRequestError && error.status === 404) throw new Error('WEBHOOK_MANAGEMENT_UNAVAILABLE');
      throw error;
    }
  }

  async releaseEndpoint(id: string): Promise<void> {
    this.pendingReconciles += 1;
    await this.enqueue(async () => {
      await this.request('DELETE', `/account/endpoints/${encodeURIComponent(id)}`);
      for (const [scheduleId, view] of this.views) {
        if (view.id === id) this.views.delete(scheduleId);
      }
      this.markReloadRequested();
      await this.reconcile({ endpointMode: 'explicit', githubMode: null });
    }).finally(() => {
      this.pendingReconciles = Math.max(0, this.pendingReconciles - 1);
    });
  }

  async restoreEndpoint(scheduleId: string): Promise<void> {
    this.pendingReconciles += 1;
    await this.enqueue(async () => {
      const generation = this.generation;
      this.markReloadRequested();
      const reconciled = await this.reconcile({ endpointMode: 'explicit', githubMode: null });
      if (generation !== this.generation) throw new Error('WEBHOOK_ACCOUNT_CHANGED');
      if (!reconciled.ok) throw new Error('WEBHOOK_RESTORE_UNAVAILABLE');
      const releaseId = this.releases.get(scheduleId);
      const wanted = this.wanted.get(scheduleId);
      if (!releaseId || !wanted?.format) throw new Error('WEBHOOK_RESTORE_UNAVAILABLE');
      const view = await this.request<RemoteEndpointView>('POST', `/endpoints/by-schedule/${encodeURIComponent(scheduleId)}/restore`, {
        releaseId, events: wanted.events, format: wanted.format,
      });
      this.releases.delete(scheduleId);
      this.problems.delete(scheduleId);
      this.views.set(scheduleId, view);
      await this.reconcile({ endpointMode: 'explicit', githubMode: null });
      this.deps.onChanged?.();
    }).finally(() => {
      this.pendingReconciles = Math.max(0, this.pendingReconciles - 1);
    });
  }

  /**
   * 打开详情、回到窗口或服务器通知时读取最新状态；不增加常驻轮询。
   * - `passive` 用于投递前核对这类后台读取：对应通道正在退避时直接沿用当前状态并返回 false。
   * - `respectRateLimit` 用于面板自动周期查询：遵守服务端 429 / Retry-After 限流窗口，限流期内不发请求。
   * - 默认（打开状态面板、用户操作）为显式刷新，照常立即重试。
   * 返回本次是否成功完成了目标通道的服务器对账（供普通 Webhook 投递前核实未释放）。
   */
  async refresh(options: {
    passive?: boolean;
    respectRateLimit?: boolean;
    target?: ReconcileTarget;
  } = {}): Promise<boolean> {
    const target: ReconcileTarget = options.target ?? 'all';
    const mode: ReconcileMode = options.passive
      ? 'passive'
      : options.respectRateLimit
        ? 'notice'
        : 'explicit';
    const forceReload = target !== 'github';
    if (options.passive && this.isTargetBlocked('passive', target)) {
      if (forceReload && !this.needsReload()) this.markReloadRequested();
      return false;
    }
    return this.requestReconcile({ mode, target, forceReload });
  }

  /** 服务器不发恢复通知，到了恢复时刻自然失效。 */
  quota(now = Date.now()): RemoteWebhookQuota | null {
    return this.exhausted && this.exhausted.resetAt > now ? this.exhausted : null;
  }

  /** 保存密钥。密钥由本机生成或用户从发送方粘贴，服务器不回显。 */
  async setSecret(scheduleId: string, secret: string): Promise<void> {
    const view = await this.currentView(scheduleId);
    this.views.set(scheduleId, await this.request<RemoteEndpointView>('PUT', `/endpoints/${view.id}/secret`, { secret }));
    this.deps.onChanged?.();
  }

  /** 换一个新地址，旧地址立即失效；配置、密钥和暂存事件都保留。 */
  async rotateUrl(scheduleId: string): Promise<{ url: string }> {
    const view = await this.currentView(scheduleId);
    const rotated = await this.request<RemoteEndpointView>('POST', `/endpoints/${view.id}/rotate`);
    this.views.set(scheduleId, rotated);
    this.deps.onChanged?.();
    return { url: rotated.url };
  }

  /** 先把最新配置同步到服务器，避免在旧格式上设置密钥。 */
  private async currentView(scheduleId: string): Promise<RemoteEndpointView> {
    this.pendingReconciles += 1;
    const view = await this.enqueue(async () => {
      const reconciled = await this.reconcile({ endpointMode: 'explicit', githubMode: null });
      if (!reconciled.ok) return undefined;
      // Capture inside the serialized lane before a queued refresh() runs.
      return this.view(scheduleId);
    }).finally(() => {
      this.pendingReconciles = Math.max(0, this.pendingReconciles - 1);
    });
    if (!view) throw new Error('Webhook endpoint is not available');
    return view;
  }

  private isLaneBlocked(lane: 'endpoints' | 'github', mode: ReconcileMode | null): boolean {
    if (mode === null || mode === 'explicit') return false;
    const backoff = lane === 'endpoints' ? this.endpointBackoff : this.githubBackoff;
    return mode === 'passive' ? backoff.isBackingOff() : backoff.isRateLimited();
  }

  private isTargetBlocked(mode: ReconcileMode, target: ReconcileTarget): boolean {
    if (mode === 'explicit') return false;
    if (target === 'endpoints') return this.isLaneBlocked('endpoints', mode);
    if (target === 'github') {
      return this.isLaneBlocked('github', mode) || (!this.loaded && this.isLaneBlocked('endpoints', mode));
    }
    return this.isLaneBlocked('endpoints', mode);
  }

  private ensureNoticeTimers(endpointMode: ReconcileMode | null, githubMode: ReconcileMode | null): void {
    if (endpointMode === 'notice' && this.endpointBackoff.isRateLimited()) {
      this.endpointBackoff.ensureRateLimitTimer(() => this.onEndpointRetryDue());
    }
    if (githubMode === 'notice' && this.githubBackoff.isRateLimited()) {
      this.githubBackoff.ensureRateLimitTimer(() => this.onGithubRetryDue());
    }
  }

  private requestReconcile(options: {
    mode: ReconcileMode;
    target?: ReconcileTarget;
    forceReload?: boolean;
    skipIfUnchanged?: boolean;
  }): Promise<boolean> {
    const target: ReconcileTarget = options.target ?? 'all';
    const forceReload = Boolean(options.forceReload);
    const skipIfUnchanged = Boolean(options.skipIfUnchanged);
    const reqEndpointMode: ReconcileMode | null = target === 'github' ? null : options.mode;
    const reqGithubMode: ReconcileMode | null = target === 'endpoints' ? null : options.mode;
    if (this.isTargetBlocked(options.mode, target)) {
      if (options.mode === 'passive' && forceReload && target !== 'github' && !this.needsReload()) {
        this.markReloadRequested();
      }
      if (options.mode === 'notice') this.ensureNoticeTimers(reqEndpointMode, reqGithubMode);
      return this.work.then(() => false);
    }
    if (forceReload && target !== 'github') {
      this.markReloadRequested();
    }
    const selectResult = (outcome: ReconcileOutcome): boolean =>
      target === 'github' ? outcome.githubOk : outcome.ok;
    const queued = this.queuedReconcile;
    if (queued && queued.generation === this.generation) {
      // Merge privilege modes per rate-limit bucket so an explicit refresh on one bucket
      // can never promote a coalesced passive/background refresh on the other bucket.
      queued.endpointMode = mergeReconcileMode(queued.endpointMode, reqEndpointMode);
      queued.githubMode = mergeReconcileMode(queued.githubMode, reqGithubMode);
      queued.skipIfUnchanged = queued.skipIfUnchanged && skipIfUnchanged;
      return queued.promise.then(selectResult);
    }
    const entry: QueuedReconcile = {
      generation: this.generation,
      endpointMode: reqEndpointMode,
      githubMode: reqGithubMode,
      skipIfUnchanged,
      promise: Promise.resolve({ ok: false, endpointSucceeded: false, githubOk: false, githubError: null }),
    };
    this.pendingReconciles += 1;
    const promise = this.enqueue(async (): Promise<ReconcileOutcome> => {
      if (this.queuedReconcile === entry) this.queuedReconcile = null;
      const endpointRequested = entry.endpointMode !== null || (!this.loaded && entry.githubMode !== null);
      const effectiveEndpointMode = entry.endpointMode ?? entry.githubMode;
      const endpointBlocked = endpointRequested && this.isLaneBlocked('endpoints', effectiveEndpointMode);
      const githubBlocked = entry.githubMode !== null && this.isLaneBlocked('github', entry.githubMode);
      const canRunEndpoints = endpointRequested && !endpointBlocked;
      const canRunGithub = entry.githubMode !== null
        && !githubBlocked
        && (entry.endpointMode === null || !endpointBlocked || (entry.githubMode === 'explicit' && this.loaded));
      if (!canRunEndpoints && !canRunGithub) {
        this.ensureNoticeTimers(effectiveEndpointMode, entry.githubMode);
        return { ok: false, endpointSucceeded: false, githubOk: false, githubError: null };
      }
      if (
        entry.skipIfUnchanged
        && this.loaded
        && !this.needsReload()
        && !this.suspended
        && !this.replaced
      ) {
        const endpointsClean = entry.endpointMode === null
          || (entry.endpointMode === 'passive' && computeEndpointSyncKey(this.wanted) === this.endpointSyncKey);
        const githubClean = entry.githubMode === null
          || (
            entry.githubMode === 'passive'
            && !this.githubError
            && !this.githubInstallPending
            && computeGithubSyncKey(this.githubPrs, this.githubAutomations) === this.githubSyncKey
          );
        if (endpointsClean && githubClean) {
          return { ok: true, endpointSucceeded: true, githubOk: true, githubError: null };
        }
      }
      return this.reconcile({
        endpointMode: entry.endpointMode,
        githubMode: entry.githubMode,
      });
    }).finally(() => {
      if (this.queuedReconcile === entry) this.queuedReconcile = null;
      this.pendingReconciles = Math.max(0, this.pendingReconciles - 1);
    });
    entry.promise = promise;
    this.queuedReconcile = entry;
    return promise.then(selectResult);
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    // Seal any pending coalesced reconcile so later callers cannot jump ahead of this operation.
    this.queuedReconcile = null;
    const generation = this.generation;
    const run = this.work.then(() => {
      if (generation !== this.generation) throw new Error('WEBHOOK_ACCOUNT_CHANGED');
      return operation();
    });
    this.work = run.then(() => undefined, () => undefined);
    return run;
  }

  private githubGuard(socket: WebSocket): () => boolean {
    const generation = this.generation;
    const subscription = this.githubSynced;
    let current = true;
    return () => current && (current = this.running && this.socket === socket
      && generation === this.generation && subscription === this.githubSynced);
  }

  private enqueueGithub<T>(operation: () => Promise<T>): Promise<T> {
    const generation = this.generation;
    const reconciled = this.work;
    const run = this.githubWork.then(() => reconciled).then(() => {
      if (generation !== this.generation) throw new Error('WEBHOOK_ACCOUNT_CHANGED');
      return operation();
    });
    this.githubWork = run.then(() => undefined, () => undefined);
    return run;
  }

  private async reconcile(
    options: { endpointMode: ReconcileMode | null; githubMode: ReconcileMode | null } = {
      endpointMode: 'explicit',
      githubMode: 'explicit',
    },
  ): Promise<ReconcileOutcome> {
    const generation = this.generation;
    const hadLoaded = this.loaded;
    // Capture an immutable snapshot before any network await so concurrent sync() mutations
    // during an in-flight request can never be stamped as synced before their own reconcile runs.
    const wantedSnapshot = new Map(this.wanted);
    const githubPrsSnapshot = [...this.githubPrs];
    const githubAutomationsSnapshot = new Map(this.githubAutomations);
    const snapshotEndpointKey = computeEndpointSyncKey(wantedSnapshot);
    const snapshotGithubKey = computeGithubSyncKey(githubPrsSnapshot, githubAutomationsSnapshot);
    let endpointSucceeded = true;
    let endpointRanAndSucceeded = false;
    let githubSucceeded = true;
    let githubSyncError: unknown = null;

    if (!this.running || !this.deps.baseUrl() || generation !== this.generation) {
      return { ok: false, endpointSucceeded: false, githubOk: false, githubError: null };
    }
    if (!(await this.deps.getAccessToken())) {
      if (generation === this.generation) {
        this.loaded = false;
        this.endpointSyncKey = '';
        this.githubSyncKey = '';
      }
      return { ok: false, endpointSucceeded: false, githubOk: false, githubError: null };
    }
    if (generation !== this.generation) {
      return { ok: false, endpointSucceeded: false, githubOk: false, githubError: null };
    }

    const wantEndpoints = options.endpointMode !== null || (!this.loaded && options.githubMode !== null);
    const effectiveEndpointMode = options.endpointMode ?? options.githubMode;
    const endpointBlocked = wantEndpoints && this.isLaneBlocked('endpoints', effectiveEndpointMode);
    if (endpointBlocked) {
      if (effectiveEndpointMode === 'notice' && this.endpointBackoff.isRateLimited()) {
        this.endpointBackoff.ensureRateLimitTimer(() => this.onEndpointRetryDue());
      }
      endpointSucceeded = false;
    } else if (wantEndpoints) {
      try {
        if (!this.loaded || this.needsReload()) {
          // Capture the requested reload sequence before the network read so any release or
          // endpoints-changed notice arriving mid-flight leaves reloadAppliedSeq < reloadRequestedSeq.
          const targetReloadSeq = this.reloadRequestedSeq;
          const { endpoints } = await this.request<{ endpoints: RemoteEndpointView[] }>('GET', '/endpoints');
          // 老服务没有释放记录接口，沿用原有接收能力。
          const result = await this.request<{ released: { scheduleId: string; releaseId: string }[] }>('GET', '/endpoints/released')
            .catch((error: unknown) => {
              if (error instanceof RemoteRequestError && error.status === 404) return { released: [] };
              throw error;
            });
          if (generation !== this.generation) {
            return { ok: false, endpointSucceeded: false, githubOk: false, githubError: null };
          }
          this.releases.clear();
          for (const [id, problem] of this.problems) if (problem === 'released') this.problems.delete(id);
          for (const release of result.released) {
            if (generation !== this.generation) {
              return { ok: false, endpointSucceeded: false, githubOk: false, githubError: null };
            }
            this.releases.set(release.scheduleId, release.releaseId);
            this.problems.set(release.scheduleId, 'released');
            await this.deps.onInvalidated?.(release.scheduleId);
          }
          if (generation !== this.generation) {
            return { ok: false, endpointSucceeded: false, githubOk: false, githubError: null };
          }
          this.views.clear();
          for (const endpoint of endpoints) this.views.set(endpoint.scheduleId, endpoint);
          this.loaded = true;
          this.reloadAppliedSeq = Math.max(this.reloadAppliedSeq, targetReloadSeq);
        }
        for (const [scheduleId, wanted] of wantedSnapshot) {
          if (generation !== this.generation) {
            return { ok: false, endpointSucceeded: false, githubOk: false, githubError: null };
          }
          if (this.releases.has(scheduleId)) continue;
          let view = this.views.get(scheduleId);
          const previousIdentity = this.identities.get(scheduleId);
          if (previousIdentity !== undefined && previousIdentity !== wanted.identity) {
            await this.deps.onInvalidated?.(scheduleId);
            if (generation !== this.generation) {
              return { ok: false, endpointSucceeded: false, githubOk: false, githubError: null };
            }
            // Disable/re-enable changes the local identity even when deletion could
            // not reach the server. Revoke first; never update an old URL/key in place.
            if (view) {
              await this.request('DELETE', `/endpoints/${view.id}`);
              this.views.delete(scheduleId);
              view = undefined;
            }
          }
          // Persist before creation: a lost PUT response must not lose the identity
          // of an endpoint that the server may already have created.
          this.rememberIdentity(scheduleId, wanted.identity);
          if (view && sameEvents(view.events, wanted.events) && (wanted.format === null || sameFormat(view.format, wanted.format))
            && (view.scheduleName === undefined || view.scheduleName === wanted.scheduleName)
            && (view.deviceName === undefined || view.deviceName === (wanted.deviceName ?? null))) {
            continue;
          }
          await this.upsert(scheduleId, wanted);
        }
        for (const [scheduleId, view] of this.views) {
          if (generation !== this.generation) {
            return { ok: false, endpointSucceeded: false, githubOk: false, githubError: null };
          }
          if (wantedSnapshot.has(scheduleId)) continue;
          await this.request('DELETE', `/endpoints/${view.id}`);
          this.views.delete(scheduleId);
          this.problems.delete(scheduleId);
        }
        for (const scheduleId of this.identities.keys()) {
          if (!wantedSnapshot.has(scheduleId)) this.rememberIdentity(scheduleId, undefined);
        }
        if (generation !== this.generation) {
          return { ok: false, endpointSucceeded: false, githubOk: false, githubError: null };
        }
        this.suspended = false;
        this.endpointBackoff.reset();
        endpointRanAndSucceeded = true;
        const latestEndpointKey = computeEndpointSyncKey(this.wanted);
        this.endpointSyncKey = this.loaded && !this.needsReload() && latestEndpointKey === snapshotEndpointKey
          ? snapshotEndpointKey
          : '';
      } catch (error) {
        if (generation !== this.generation) {
          return { ok: false, endpointSucceeded: false, githubOk: false, githubError: null };
        }
        const terminalAuthOrAccount = error instanceof RemoteRequestError
          && (error.status === 401 || error.status === 403);
        if (!hadLoaded || terminalAuthOrAccount) {
          this.loaded = false;
        } else if (!this.needsReload()) {
          this.markReloadRequested();
        }
        this.endpointSyncKey = '';
        if (error instanceof RemoteRequestError && error.code === 'WEBHOOK_ACCOUNT_SUSPENDED') this.suspended = true;
        const failures = this.endpointBackoff.recordFailure({
          retryAfterMs: error instanceof RemoteRequestError ? error.retryAfterMs : undefined,
          enforceBackoff: true,
          rateLimited: error instanceof RemoteRequestError && error.status === 429,
        }, () => this.onEndpointRetryDue());
        this.deps.logger.warn?.('[schedule-webhook] sync failed', { error: String(error), failures });
        endpointSucceeded = false;
      }
    }

    const wantGithub = options.githubMode !== null;
    const canRunGithubPhase = wantGithub && this.loaded
      && (endpointSucceeded || (options.githubMode === 'explicit' && endpointBlocked));
    if (canRunGithubPhase) {
      const githubBlocked = this.isLaneBlocked('github', options.githubMode);
      if (githubBlocked) {
        if (options.githubMode === 'notice' && this.githubBackoff.isRateLimited()) {
          this.githubBackoff.ensureRateLimitTimer(() => this.onGithubRetryDue());
        }
        githubSucceeded = false;
      } else {
        try {
          await this.syncGithub(githubPrsSnapshot, githubAutomationsSnapshot);
          if (generation !== this.generation) {
            return { ok: false, endpointSucceeded: false, githubOk: false, githubError: null };
          }
          this.githubBackoff.reset();
          const latestGithubKey = computeGithubSyncKey(this.githubPrs, this.githubAutomations);
          this.githubSyncKey = !this.githubError && !this.githubInstallPending && latestGithubKey === snapshotGithubKey
            ? snapshotGithubKey
            : '';
        } catch (error) {
          if (generation !== this.generation) {
            return { ok: false, endpointSucceeded: false, githubOk: false, githubError: null };
          }
          githubSyncError = error;
          githubSucceeded = false;
          const preserveReconciledGithub = error instanceof RemoteRequestError
            && error.status === 429
            && !this.githubError
            && this.github.available
            && Boolean(this.github.login)
            && Boolean(this.github.endpointId)
            && buildGithubSubscription(this.github, githubPrsSnapshot, githubAutomationsSnapshot).key === this.githubSynced;
          if (!preserveReconciledGithub) {
            this.githubError = error;
          }
          this.githubSyncKey = '';
          this.githubBackoff.recordFailure({
            retryAfterMs: error instanceof RemoteRequestError ? error.retryAfterMs : undefined,
            enforceBackoff: true,
            rateLimited: error instanceof RemoteRequestError && error.status === 429,
          }, () => this.onGithubRetryDue());
        }
      }
    } else if (wantGithub) {
      githubSucceeded = false;
    }

    this.deps.onChanged?.();
    this.updateConnection();
    // If a release or endpoints-changed invalidation arrived while this endpoint reload was
    // in flight (including while rate-limit backoff was still active before endpointBackoff.reset()),
    // schedule the owed follow-up reload now instead of losing it when clearing the old retry timer.
    const invalidatedInFlight = this.needsReload();
    if (
      endpointRanAndSucceeded
      && this.running
      && generation === this.generation
      && invalidatedInFlight
      && !this.endpointBackoff.isRateLimited()
    ) {
      void this.requestReconcile({ mode: 'notice', target: 'endpoints' }).catch(() => undefined);
    }
    return {
      // Fail-closed for ordinary delivery & mutation callers whenever a newer invalidation arrived
      // mid-flight so a released webhook can never execute before the owed reload completes.
      ok: endpointSucceeded && !invalidatedInFlight,
      endpointSucceeded,
      githubOk: githubSucceeded,
      githubError: githubSyncError,
    };
  }

  private async upsert(scheduleId: string, { events, format, scheduleName, deviceName }: WantedEndpoint): Promise<void> {
    // 本机认不出发送方时沿用服务器上的格式；新建时没有可沿用的，只能报错。
    const effective = format ?? this.views.get(scheduleId)?.format ?? null;
    if (!effective) {
      this.problems.set(scheduleId, 'unsupported');
      return;
    }
    try {
      const view = await this.request<RemoteEndpointView>('PUT', `/endpoints/by-schedule/${encodeURIComponent(scheduleId)}`, {
        events,
        format: effective,
        scheduleName,
        ...(deviceName !== undefined ? { deviceName } : {}),
      });
      this.views.set(scheduleId, view);
      this.problems.delete(scheduleId);
    } catch (error) {
      if (
        !(error instanceof RemoteRequestError)
        || error.status >= 500
        || error.status === 429
        || error.status === 403
        || error.status === 401
      ) throw error;
      // 这一个任务的问题，不挡住其他任务。
      this.problems.set(scheduleId, error.code === 'WEBHOOK_ENDPOINT_LIMIT' ? 'limit'
        : error.code === 'WEBHOOK_ENDPOINT_RELEASED' ? 'released'
          // 400／422 是服务器不认这份端点定义，实际只有格式版本不一致这一种；重试不会变。
          : error.status === 400 || error.status === 422 ? 'unsupported' : 'failed');
    }
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const generation = this.generation;
    const baseUrl = this.deps.baseUrl();
    const send = async (): Promise<Response> => {
      const token = await this.deps.getAccessToken();
      if (generation !== this.generation || baseUrl !== this.deps.baseUrl()) throw new Error('WEBHOOK_ACCOUNT_CHANGED');
      if (!token) throw new RemoteRequestError(401, 'SIGNED_OUT');
      return this.deps.fetch(`${baseUrl}/api/v1${path}`, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    };
    let response = await send();
    if (generation !== this.generation || baseUrl !== this.deps.baseUrl()) throw new Error('WEBHOOK_ACCOUNT_CHANGED');
    if (response.status === 401 && (await this.deps.refreshAccessToken())) response = await send();
    if (generation !== this.generation || baseUrl !== this.deps.baseUrl()) throw new Error('WEBHOOK_ACCOUNT_CHANGED');
    if (!response.ok) {
      const retryAfterMs = response.status === 429 || response.status === 503
        ? parseRetryAfterMs(response)
        : undefined;
      const parsed = (await response.json().catch(() => null)) as { error?: { code?: string } } | null;
      if (generation !== this.generation || baseUrl !== this.deps.baseUrl()) throw new Error('WEBHOOK_ACCOUNT_CHANGED');
      throw new RemoteRequestError(response.status, parsed?.error?.code, retryAfterMs);
    }
    const result = response.status === 204 ? undefined : await response.json();
    if (generation !== this.generation || baseUrl !== this.deps.baseUrl()) throw new Error('WEBHOOK_ACCOUNT_CHANGED');
    return result as T;
  }

  /** 只有需要接收事件时才保持连接。 */
  private updateConnection(): void {
    if (this.running && (this.wanted.size > 0 || (this.github.login && (this.githubPrs.length > 0 || this.githubAutomations.size > 0))) && !this.suspended && !this.replaced) void this.connect();
    else this.closeSocket();
  }

  private async connect(): Promise<void> {
    if (this.replaced || this.socket || this.connecting || this.reconnectTimer || !this.deps.baseUrl()) return;
    this.connecting = true;
    const generation = this.generation;
    try {
      const token = await this.deps.getAccessToken();
      if (!token || !this.running || generation !== this.generation) return;
      const url = `${this.deps.baseUrl().replace(/^http/, 'ws')}/ws`;
      const options = await this.deps.socketOptions(url);
      if (!this.running || generation !== this.generation) return;
      this.open(url, token, options);
    } catch (error) {
      this.deps.logger.warn?.('[schedule-webhook] connect failed', { error: String(error) });
      this.scheduleReconnect();
    } finally {
      this.connecting = false;
    }
  }

  private open(url: string, token: string, options: Pick<ClientOptions, 'agent'>): void {
    const socket = new WebSocket(url, {
      headers: { Authorization: `Bearer ${token}` },
      handshakeTimeout: 15_000,
      ...options,
    });
    this.socket = socket;
    this.githubVerified.clear();
    this.githubBatchFailed = false;
    this.clearGithubOverflowState();
    this.lastSocketActivity = 0;
    let rejected = false;
    socket.on('unexpected-response', (_request, response) => {
      rejected = response.statusCode === 401;
      socket.terminate();
    });
    socket.on('message', (raw) => this.onFrame(socket, String(raw)));
    socket.on('ping', () => {
      if (this.socket !== socket) return;
      this.lastSocketActivity = Date.now();
      this.refreshGithubHealth();
    });
    socket.on('error', (error) => {
      this.deps.logger.warn?.('[schedule-webhook] connection error', { error: String(error) });
    });
    socket.on('close', (code) => {
      if (this.socket !== socket) return;
      this.socket = null;
      const wasConnected = this.connected;
      this.connected = false;
      this.githubVerified.clear();
      if (code === CLOSE_REPLACED) this.replaced = true;
      if (wasConnected) this.deps.onChanged?.();
      void this.onClosed(code, rejected);
    });
  }

  private async onClosed(code: number, rejected: boolean): Promise<void> {
    if (!this.running) return;
    if (code === CLOSE_ACCOUNT_SUSPENDED) {
      this.suspended = true;
      this.deps.onChanged?.();
      return;
    }
    if (code === CLOSE_REPLACED) return;
    if (rejected || code === CLOSE_TOKEN_EXPIRED) {
      // 连续被拒绝时只强制刷新一次，避免坏凭证形成刷新风暴。
      if (rejected && this.refreshedAfterRejection) {
        this.scheduleReconnect();
        return;
      }
      this.refreshedAfterRejection = rejected;
      const refreshed = await this.deps.refreshAccessToken().catch(() => false);
      if (refreshed && this.running) {
        void this.connect();
        return;
      }
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (!this.running || this.replaced || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.updateConnection();
    }, connectionBackoffDelayMs(this.attempt));
    this.reconnectTimer.unref?.();
    this.attempt += 1;
  }

  private onFrame(socket: WebSocket, raw: string): void {
    if (this.socket !== socket) return;
    this.lastSocketActivity = Date.now();
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    if (frame.type === 'welcome') {
      this.attempt = 0;
      this.refreshedAfterRejection = false;
      this.connected = true;
      this.markReloadRequested();
      void this.requestReconcile({ mode: 'notice', target: 'all' }).catch(() => undefined);
      this.deps.onChanged?.();
      return;
    }
    if (frame.type === 'endpoints-changed') {
      this.markReloadRequested();
      void this.requestReconcile({ mode: 'notice', target: 'all' }).catch(() => undefined);
      return;
    }
    if (frame.type === 'quota') {
      this.onQuota(frame);
      return;
    }
    if (frame.type !== 'events') return;
    const batch = parseBatch(frame);
    if (!batch) return;
    const { batchId, ...delivery } = batch;
    let canAcknowledge = () => this.socket === socket && this.running;
    // Persist task doorbells on the ordinary admission lane. Only PR lookups
    // join the GitHub lane, so a slow PR cannot delay an unrelated App task.
    const receive = this.enqueue(async () => {
      if (this.socket !== socket || !this.running) return;
      if (delivery.scheduleId !== GITHUB_WATCH_SCHEDULE) { await this.deps.onBatch(delivery); return; }
      if (delivery.endpointId !== this.github.endpointId || !this.github.login) throw new Error('GitHub subscription is not reconciled');
      const isCurrent = this.githubGuard(socket);
      canAcknowledge = isCurrent;
      await this.deps.onGithubBatch?.({ ...delivery, batchId }, isCurrent);
      return isCurrent;
    }).then(async (isCurrent) => {
      if (!isCurrent?.()) return;
      const covered = this.coveredGithubPrs();
      const heads = await this.deps.githubPrHeads?.(covered) ?? {};
      if (!isCurrent()) return;
      // Unknown/evicted heads are re-read once, never every PR in the repository.
      const unknown = covered.filter(url => !heads[url] && delivery.events.some(event => ['check_run', 'check_suite', 'status', 'workflow_run'].includes(event.event) && event.number === undefined
        && event.repository?.toLowerCase() === url.split('/').slice(3, 5).join('/').toLowerCase()));
      const eventUrls = [...new Set([...matchingGithubPrs(covered, delivery.events, heads), ...unknown])];
      const eventNotify = matchingGithubPrs(covered,
        delivery.events.filter(event => !['check_run', 'check_suite', 'status'].includes(event.event)), heads);
      const elapsedSinceOverflow = this.lastGithubOverflowAt > 0
        ? Date.now() - this.lastGithubOverflowAt
        : Number.POSITIVE_INFINITY;
      const deferOverflow = delivery.omitted > 0 && !this.githubBatchFailed
        && elapsedSinceOverflow >= 0 && elapsedSinceOverflow < GITHUB_OVERFLOW_COOLDOWN_MS;
      const recover = (delivery.omitted > 0 && !deferOverflow) || this.githubBatchFailed;
      if (recover && covered.length) this.githubBatchFailed = true;
      if (deferOverflow && covered.length && !this.deps.onGithubPrs) {
        throw new Error('GITHUB_RECEIVER_UNAVAILABLE');
      }
      const urls = recover ? covered : eventUrls;
      if (urls.length) {
        if (!this.deps.onGithubPrs) throw new Error('GITHUB_RECEIVER_UNAVAILABLE');
        await this.enqueueGithub(async () => {
          if (!isCurrent()) return;
          const now = Date.now();
          const queuedElapsed = this.lastGithubOverflowAt > 0 ? now - this.lastGithubOverflowAt : Number.POSITIVE_INFINITY;
          // If another queued overflow sweep just completed while this batch waited in the
          // GitHub lane, coalesce into one trailing sweep and only refresh explicit event targets now.
          const coalesceQueuedOverflow = recover && delivery.omitted > 0 && !this.githubBatchFailed
            && queuedElapsed >= 0 && queuedElapsed < GITHUB_OVERFLOW_COOLDOWN_MS;
          const runRecover = recover && !coalesceQueuedOverflow;
          const runUrls = runRecover ? covered : eventUrls;
          if (!runUrls.length) {
            if (coalesceQueuedOverflow && covered.length) {
              this.scheduleGithubOverflowSweep(socket, GITHUB_OVERFLOW_COOLDOWN_MS - queuedElapsed);
            }
            return;
          }
          const runNotify = runRecover ? covered : eventNotify;
          const reviews = matchingGithubPrs(covered, delivery.events.filter(event => ['pull_request_review', 'pull_request_review_comment', 'pull_request_review_thread'].includes(event.event)));
          const closed = matchingGithubPrs(covered, delivery.events.filter(event => event.event === 'pull_request' && event.action === 'closed'));
          await this.deps.onGithubPrs!(runUrls, isCurrent, { reason: runRecover ? 'overflow' : 'event', notify: runNotify,
            ...(reviews.length ? { reviews } : {}), ...(closed.length ? { closed } : {}) });
          if (isCurrent()) {
            this.githubBatchFailed = false;
            if (runRecover) {
              this.lastGithubOverflowAt = Date.now();
              if (this.githubOverflowTimer) {
                clearTimeout(this.githubOverflowTimer);
                this.githubOverflowTimer = null;
              }
            } else if (coalesceQueuedOverflow && covered.length) {
              this.scheduleGithubOverflowSweep(socket, GITHUB_OVERFLOW_COOLDOWN_MS - queuedElapsed);
            }
          }
        });
      }
      if (deferOverflow && covered.length && isCurrent()) {
        this.scheduleGithubOverflowSweep(socket, GITHUB_OVERFLOW_COOLDOWN_MS - elapsedSinceOverflow);
      }
    });
    receive.then(
      () => {
        if (canAcknowledge() && socket.readyState === socket.OPEN) socket.send(JSON.stringify({ type: 'ack', batchId }));
      },
      (error) => {
        if (canAcknowledge() && delivery.scheduleId === GITHUB_WATCH_SCHEDULE) this.githubBatchFailed = true;
        // 不 ack：服务器保留这批事件，之后重发。
        this.deps.logger.warn?.('[schedule-webhook] batch not stored', { error: String(error) });
      },
    );
  }

  private onQuota({ limit, resetAt }: Record<string, unknown>): void {
    if (typeof limit !== 'number' || typeof resetAt !== 'number') return;
    if (this.exhausted?.resetAt === resetAt) return;
    this.exhausted = { limit, resetAt };
    this.deps.onChanged?.();
    // The generic allowance is still visible to ordinary Webhook tasks. A
    // GitHub-only device must not show an unrelated "notifications stopped" alert.
    if (this.wanted.size || !this.github.dailyQuotaExempt) this.deps.onQuotaExhausted?.(this.exhausted);
  }

  private clearGithubOverflowState(): void {
    this.lastGithubOverflowAt = 0;
    if (this.githubOverflowTimer) {
      clearTimeout(this.githubOverflowTimer);
      this.githubOverflowTimer = null;
    }
  }

  private scheduleGithubOverflowSweep(socket: WebSocket, delayMs: number): void {
    if (this.githubOverflowTimer || !this.running || this.socket !== socket) return;
    const generation = this.generation;
    const login = this.github.login;
    const endpointId = this.github.endpointId;
    if (!login || !endpointId) return;
    // Bind only to the account/connection boundary here, not to the earlier `githubSynced` snapshot:
    // adding or removing a followed PR before the cooldown expires must not drop an already-ACKed
    // overflow sweep for the remaining PRs.
    const sameConnection = () => this.running && this.socket === socket && generation === this.generation
      && this.github.login === login && this.github.endpointId === endpointId;
    this.githubOverflowTimer = setTimeout(() => {
      this.githubOverflowTimer = null;
      if (!sameConnection()) return;
      if (!this.deps.onGithubPrs) {
        if (this.coveredGithubPrs().length) this.githubBatchFailed = true;
        return;
      }
      void this.enqueueGithub(async () => {
        if (!sameConnection()) return;
        const currentCovered = this.coveredGithubPrs();
        if (!currentCovered.length) return;
        const isCurrent = this.githubGuard(socket);
        await this.deps.onGithubPrs!(currentCovered, isCurrent, { reason: 'overflow', notify: currentCovered });
        if (isCurrent()) {
          this.githubBatchFailed = false;
          this.lastGithubOverflowAt = Date.now();
        } else if (sameConnection()) {
          // Subscription changed while this sweep was in flight on the same account/connection;
          // re-run once under the updated subscription instead of dropping the owed sweep.
          this.scheduleGithubOverflowSweep(socket, 0);
        }
      }).catch((error) => {
        if (!sameConnection()) return;
        this.githubBatchFailed = true;
        this.deps.logger.warn?.('[schedule-webhook] GitHub overflow recovery failed', { error: String(error) });
        this.scheduleGithubOverflowSweep(socket, RECONCILE_RETRY_MS);
      });
    }, Math.max(0, delayMs));
    this.githubOverflowTimer.unref?.();
  }

  private clearTimers(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.endpointBackoff.reset();
    this.githubBackoff.reset();
    this.clearGithubOverflowState();
    this.attempt = 0;
    this.refreshedAfterRejection = false;
  }

  private closeSocket(): void {
    const socket = this.socket;
    this.socket = null;
    this.connected = false;
    this.githubVerified.clear();
    this.githubBatchFailed = false;
    this.clearGithubOverflowState();
    this.lastSocketActivity = 0;
    if (!socket) return;
    socket.removeAllListeners('close');
    socket.on('error', () => undefined);
    socket.close();
  }
}
