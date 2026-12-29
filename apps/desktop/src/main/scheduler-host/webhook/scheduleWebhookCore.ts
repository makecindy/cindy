import { runOutsideDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { runOutsideTaskActionContext } from '../../maker-ipc/taskActionAuthorization.js';
import { withoutScheduleReplyOrigin } from '../replyOrigin.js';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import path from 'node:path';
import {
  ScheduleWebhookQueue,
  isGithubPrTriggerUrl,
  isManagedWebhookSource,
  sameManagedWebhookScope,
  pluginEventSubscriptions,
  type PluginPublishedEvent,
  schedulePrTriggers,
  scheduleWebhookEventMatches,
  isValidWebhookSecret,
  resolveScheduleWebhookFormat,
  webhookSecretKind,
  type Schedule,
  type ScheduleWebhookQueueState,
  type Scheduler,
} from '@cindy/maker-scheduler';
import { atomicWriteFileSync, readAtomicFileSync } from '../../utils/atomicWriteFile.js';
import { createWebhookIngress, type WebhookDeliveryOutcome } from './ingress.js';
import { manualWebhookStatusProblem } from './webhookEndpointCore.js';
import type { GithubAppStatus } from './github';
import {
  pluginEventSourceStatus,
  setPluginEventSink,
  setPluginEventSubscriptions,
  type PluginEventPublishResult,
  type PluginEventSourceStatus,
} from './pluginEvents.js';
import {
  ScheduleWebhookRemote,
  type RemoteWebhookBatch,
  type RemoteWebhookQuota,
  type ScheduleWebhookRemoteDeps,
} from './remote.js';

function runDetached<T>(work: () => T): T {
  return withoutScheduleReplyOrigin(() =>
    runOutsideTaskActionContext(() =>
      runOutsideDeviceLinkInvokeContext(work)));
}

export interface WebhookPlatform {
  dataDir: string;
  assertCurrent?(): void;
  secureStorageAvailable(): boolean;
  encryptString(secret: string): Buffer;
  decryptString(bytes: Buffer): string;
}
const PATH_PREFIX = '/schedule-webhook/';
const MAX_BODY_BYTES = 5 * 1024 * 1024;

const STATUS_BY_OUTCOME: Record<WebhookDeliveryOutcome, number> = {
  queued: 202,
  duplicate: 200,
  ignored: 200,
  filtered: 200,
  ping: 200,
  'not-found': 404,
  'no-secret': 401,
  'bad-signature': 401,
  'rate-limited': 429,
  'store-failed': 503,
};

export type ScheduleWebhookReceiver = 'cloud' | 'local' | 'signed-out' | 'unavailable';

export interface ScheduleWebhookStatus {
  receiver: ScheduleWebhookReceiver;
  url?: string;
  hasSecret: boolean;
  lastReceivedAt?: number;
  received: number;
  ignored: number;
  dispatched?: number;
  maxRuns?: number;
  limitReachedAt?: number;
  connected?: boolean;
  problem?: 'limit' | 'failed' | 'unsupported' | 'suspended' | 'quota' | 'released';
  quotaLimit?: number;
  quotaResetAt?: number;
  plugins?: PluginEventSourceStatus[];
}

const isPluginSource = (schedule: Schedule | null | undefined): boolean =>
  schedule?.webhookTrigger?.source?.preset === 'plugin';

export interface ScheduleWebhookHostOptions {
  local?: boolean;
  remote?: Omit<ScheduleWebhookRemoteDeps, 'onBatch' | 'onChanged'> & { isSignedIn(): boolean };
  skipBacklog?(scheduleId: string): Promise<void>;
  onStatusChanged?(): void;
  onQuotaExhausted?(quota: RemoteWebhookQuota): void;
}

export interface WebhookLogger {
  info?: (message: string, meta?: Record<string, unknown>) => void;
  warn?: (message: string, meta?: Record<string, unknown>) => void;
}

function writeAtomically(file: string, content: string, assertCurrent?: () => void): void {
  assertCurrent?.();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(file, content);
}

function generateSecret(whsec: boolean): string {
  const bytes = randomBytes(32);
  return whsec ? `whsec_${bytes.toString('base64')}` : bytes.toString('hex');
}

function loadState(file: string): ScheduleWebhookQueueState {
  const raw = readAtomicFileSync(file);
  if (raw === null) return { endpoints: {} };
  const parsed = JSON.parse(raw) as Partial<ScheduleWebhookQueueState>;
  return { port: parsed.port, openedAt: parsed.openedAt, endpoints: parsed.endpoints ?? {} };
}

function remoteIdentityStore(file: string, assertCurrent?: () => void): NonNullable<ScheduleWebhookRemoteDeps['identityStore']> {
  return {
    load: () => {
      const raw = readAtomicFileSync(file);
      if (raw === null) return {};
      const value: unknown = JSON.parse(raw);
      if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.values(value).some((identity) => typeof identity !== 'string' || !identity)) {
        throw new Error('Invalid webhook identity store');
      }
      return value as Record<string, string>;
    },
    save: (identities) => writeAtomically(file, JSON.stringify(identities), assertCurrent),
  };
}

export class ScheduleWebhookCore {
  private readonly queue: ScheduleWebhookQueue;
  private readonly secrets = new Map<string, string>();
  private readonly deliver: ReturnType<typeof createWebhookIngress>;
  private readonly remote: ScheduleWebhookRemote | null;
  private byEndpoint = new Map<string, Schedule>();
  private trackedGithubPrUrls = new Set<string>();
  private healthyGithubPrUrls = new Set<string>();
  private githubHealthTimer: ReturnType<typeof setInterval> | undefined;
  private server: Server | null = null;
  private port: number | undefined;
  private stopped = false;
  private releasePluginEvents: (() => void) | null = null;
  private refreshing: Promise<void> = Promise.resolve();
  private refreshQueued = false;
  private readonly onChanged = () => {
    if (this.refreshQueued) return;
    this.refreshQueued = true;
    runDetached(() => {
      this.refreshing = this.refreshing.then(() => {
        this.refreshQueued = false;
        return this.refresh();
      }).catch((error) => {
        this.logger.warn?.('[schedule-webhook] refresh failed', { error: String(error) });
      });
    });
  };

  constructor(
    private readonly scheduler: Scheduler,
    private readonly logger: WebhookLogger,
    private readonly platform: WebhookPlatform,
    private readonly options: ScheduleWebhookHostOptions = {},
  ) {
    this.remote = options.remote
      ? new ScheduleWebhookRemote({
          ...options.remote,
          ...(options.remote.onGithubPrs
            ? { onGithubPrs: (urls, isCurrent, refresh) => runDetached(() => options.remote!.onGithubPrs!(urls, isCurrent, refresh)) }
            : {}),
          identityStore: remoteIdentityStore(this.dataPath('remote-identities.json'), platform.assertCurrent),
          onBatch: (batch) => runDetached(() => this.acceptBatch(batch)),
          onGithubBatch: (batch, isCurrent) => runDetached(() => this.acceptGithubBatch(batch, isCurrent)),
          onInvalidated: (id) => runDetached(() => this.queue.forget(id)),
          onChanged: () => runDetached(() => {
            this.reconcileGithubPrHealth();
            options.onStatusChanged?.();
          }),
          ...(options.onQuotaExhausted
            ? { onQuotaExhausted: (quota) => runDetached(() => options.onQuotaExhausted!(quota)) }
            : {}),
        })
      : null;
    const stateFile = this.dataPath('state.json');
    this.queue = new ScheduleWebhookQueue({
      load: async () => loadState(stateFile),
      save: async (state) => writeAtomically(stateFile, JSON.stringify(state), platform.assertCurrent),
      getSchedule: (id) => scheduler.get(id),
      isBusy: (id) => scheduler.getInflightCount(id) > 0,
      runStarted: async (id, runId) => {
        const run = await scheduler.findRun(id, runId);
        if (!run) return false;
        return !!run.sessionId || (run.status !== 'running' && run.status !== 'interrupted')
          || (await scheduler.get(id))?.executionMode === 'script';
      },
      fire: (id, webhook, onRunCreated) => runDetached(async () => {
        if (this.remote && !this.options.local && !isPluginSource(await scheduler.get(id))) {
          await this.remote.refresh({ passive: true });
          if (this.remote.problem(id) === 'released') return {};
          if (!this.remote.canDeliver(id)) return { deferred: true };
        }
        if (this.stopped) return { deferred: true };
        platform.assertCurrent?.();
        return scheduler.dispatchEvent(id, { kind: 'webhook', webhook, onRunCreated });
      }),
      ...(options.skipBacklog ? { skipBacklog: (id: string) => runDetached(() => options.skipBacklog!(id)) } : {}),
      onMaxRunsReached: (id, { maxRuns, dispatched, endpointId }) => runDetached(async () => {
        if (this.stopped) return;
        await this.refreshing;
        if (this.stopped) return;
        const current = await scheduler.get(id);
        const liveMaxRuns = current?.webhookTrigger?.maxRuns;
        const snapshot = this.queue.snapshot(id);
        if (
          !current
          || current.status !== 'active'
          || (endpointId !== undefined && current.webhookTrigger?.endpointId !== endpointId)
          || liveMaxRuns === undefined
          || snapshot.limitReachedAt === undefined
          || (snapshot.dispatched ?? 0) < liveMaxRuns
        ) {
          return;
        }
        const effectiveDispatched = snapshot.dispatched ?? dispatched;
        logger.info?.('[schedule-webhook] maxRuns reached, pausing schedule', {
          scheduleId: id,
          maxRuns: liveMaxRuns ?? maxRuns,
          dispatched: effectiveDispatched,
        });
        try {
          platform.assertCurrent?.();
          const paused = await scheduler.pause(id, {
            webhookLimit: {
              ...(endpointId !== undefined ? { endpointId } : {}),
              dispatched: effectiveDispatched,
            },
          });
          if (paused?.status === 'paused') options.onStatusChanged?.();
        } catch (error) {
          logger.warn?.('[schedule-webhook] failed to pause schedule after maxRuns', { scheduleId: id, error: String(error) });
        }
      }),
      now: () => Date.now(),
      onError: (message, detail) => logger.warn?.(`[schedule-webhook] ${message}`, detail),
    });
    this.deliver = createWebhookIngress({
      findSchedule: (endpointId) => {
        const schedule = this.byEndpoint.get(endpointId);
        return isManagedWebhookSource(schedule?.webhookTrigger?.source) ? undefined : schedule;
      },
      readSecret: (endpointId) => this.readSecret(endpointId),
      accept: (id, event) => this.queue.accept(id, event),
      touch: (id) => this.queue.touch(id),
      now: () => Date.now(),
      onStoreError: (error) => logger.warn?.('[schedule-webhook] store failed', { error: String(error) }),
    });
  }

  async start(): Promise<void> {
    return runDetached(async () => {
      await this.queue.start();
      if (this.stopped) {
        this.queue.stop();
        return;
      }
      this.port = this.queue.port;
      this.releasePluginEvents = setPluginEventSink((plugin, event, assertBeforeAccept) =>
        this.acceptPluginEvent(plugin, event, assertBeforeAccept));
      this.scheduler.on('changed', this.onChanged);
      await this.refresh();
      if (!this.stopped && this.remote && !this.options.local) {
        this.githubHealthTimer = setInterval(() => this.reconcileGithubPrHealth(true), 30_000);
        this.githubHealthTimer.unref?.();
      }
      if (!this.stopped) await this.sweepOrphans();
    });
  }

  private async sweepOrphans(): Promise<void> {
    const liveIds = new Set([...this.byEndpoint.values()].map((schedule) => schedule.id));
    for (const id of this.queue.ids()) if (!liveIds.has(id)) await this.queue.forget(id);
    let files: string[] = [];
    try {
      files = fs.readdirSync(this.dataPath('secrets'));
    } catch {
      return;
    }
    for (const file of files) {
      if (file.endsWith('.enc') && !this.byEndpoint.has(file.slice(0, -'.enc'.length))) {
        this.platform.assertCurrent?.();
        fs.rmSync(this.dataPath('secrets', file), { force: true });
      }
    }
  }

  async stop(): Promise<void> {
    return runDetached(async () => {
      this.stopped = true;
      clearInterval(this.githubHealthTimer);
      const previouslyHealthy = [...this.healthyGithubPrUrls];
      this.trackedGithubPrUrls.clear();
      this.healthyGithubPrUrls.clear();
      this.releasePluginEvents?.();
      this.releasePluginEvents = null;
      this.scheduler.off('changed', this.onChanged);
      this.remote?.stop();
      this.queue.stop();
      this.secrets.clear();
      await this.closeServer();
      if (previouslyHealthy.length > 0 && this.canRearm()) {
        void this.scheduler.rearmDeferredPrSchedules(previouslyHealthy).catch(() => undefined);
      }
    });
  }

  receiver(): ScheduleWebhookReceiver {
    if (this.options.local) return 'local';
    const remote = this.options.remote;
    if (!remote?.baseUrl()) return 'unavailable';
    return remote.isSignedIn() ? 'cloud' : 'signed-out';
  }

  authChanged(ownerChanged = false): void {
    if (this.options.local || this.stopped) return;
    runDetached(() => {
      if (ownerChanged) this.remote?.pause();
      this.onChanged();
    });
  }

  async githubStatus(): Promise<GithubAppStatus> {
    return runDetached(() => this.remote?.githubStatus() ?? Promise.resolve({ available: false }));
  }

  githubEventsHealthy(url: string): boolean {
    const healthy = this.remote?.githubEventsHealthy(url) ?? false;
    const normalized = url.toLowerCase();
    if (healthy && !this.stopped && this.trackedGithubPrUrls.has(normalized)) {
      this.healthyGithubPrUrls.add(normalized);
    }
    return healthy;
  }

  async connectGithub(): Promise<string> {
    if (this.receiver() !== 'cloud' || !this.remote) throw new Error('WEBHOOK_ACCOUNT_REQUIRED');
    const remote = this.remote;
    return runDetached(() => remote.connectGithub());
  }

  async refreshGithubAuthorization(credential: { refreshToken: string } | { recovery: string }) {
    if (this.receiver() !== 'cloud' || !this.remote) throw new Error('WEBHOOK_ACCOUNT_REQUIRED');
    const remote = this.remote;
    return runDetached(() => remote.refreshGithubAuthorization(credential));
  }

  async installGithub(): Promise<string | undefined> {
    if (this.receiver() !== 'cloud' || !this.remote) throw new Error('WEBHOOK_ACCOUNT_REQUIRED');
    const remote = this.remote;
    return runDetached(() => remote.installGithub());
  }

  async disconnectGithub(): Promise<void> {
    if (this.receiver() !== 'cloud' || !this.remote) throw new Error('WEBHOOK_ACCOUNT_REQUIRED');
    const remote = this.remote;
    return runDetached(async () => {
      await remote.disconnectGithub();
      for (const schedule of this.byEndpoint.values()) {
        if (schedule.webhookTrigger?.source?.preset === 'github-app') await this.queue.forget(schedule.id);
      }
    });
  }

  async accountOverview() {
    if (this.receiver() !== 'cloud' || !this.remote) throw new Error('WEBHOOK_ACCOUNT_REQUIRED');
    const remote = this.remote;
    return runDetached(async () => {
      const schedules = await this.scheduler.list();
      this.platform.assertCurrent?.();
      const overview = await remote.accountOverview();
      this.platform.assertCurrent?.();
      return { ...overview, endpoints: overview.endpoints.map((endpoint) => ({
        ...endpoint,
        scheduleName: endpoint.currentDevice
          ? schedules.find((schedule) => schedule.id === endpoint.scheduleId)?.name ?? endpoint.scheduleName
          : endpoint.scheduleName,
      })) };
    });
  }

  async releaseEndpoint(id: string): Promise<void> {
    if (this.receiver() !== 'cloud' || !this.remote) throw new Error('WEBHOOK_ACCOUNT_REQUIRED');
    const remote = this.remote;
    await runDetached(() => remote.releaseEndpoint(id));
  }

  async restoreEndpoint(schedule: Schedule): Promise<void> {
    if (isPluginSource(schedule)) throw new Error('PLUGIN_EVENT_SOURCE');
    if (schedule.webhookTrigger?.source?.preset === 'github-app') throw new Error('GITHUB_APP_MANAGED_CONNECTION');
    if (!schedule.webhookTrigger || this.receiver() !== 'cloud' || !this.remote) throw new Error('WEBHOOK_ACCOUNT_REQUIRED');
    const remote = this.remote;
    await runDetached(() => remote.restoreEndpoint(schedule.id));
  }

  async refreshStatus(): Promise<void> {
    if (this.receiver() === 'cloud') await runDetached(() => this.remote?.refreshIfStale());
  }

  status(schedule: Schedule): ScheduleWebhookStatus | null {
    const endpointId = schedule.webhookTrigger?.endpointId;
    if (!endpointId) return null;
    const receiver = this.receiver();
    const counters = this.queue.snapshot(schedule.id);
    const maxRuns = schedule.webhookTrigger?.maxRuns;
    const limitMeta = maxRuns !== undefined ? { maxRuns } : {};
    const source = schedule.webhookTrigger?.source;
    if (source?.preset === 'plugin') {
      return { receiver, hasSecret: true, ...counters, ...limitMeta, plugins: source.sources.map((item) => pluginEventSourceStatus(item.plugin)) };
    }
    if (receiver === 'local') {
      return {
        receiver,
        ...(this.server && this.port ? { url: this.urlFor(endpointId) } : {}),
        hasSecret: fs.existsSync(this.secretFile(endpointId)),
        ...counters,
        ...limitMeta,
      };
    }
    if (receiver !== 'cloud' || !this.remote) return { receiver, hasSecret: false, ...counters, ...limitMeta };
    if (schedule.webhookTrigger?.source?.preset === 'github-app') {
      return { receiver, hasSecret: true, ...counters, ...limitMeta,
        connected: this.remote.isConnected() && this.remote.canDeliverGithub(schedule.id),
        ...(this.remote.canDeliverGithub(schedule.id) ? {} : { problem: 'failed' as const }) };
    }
    const view = this.remote.view(schedule.id);
    const serverReceivedAt = view?.lastReceivedAt ? Date.parse(view.lastReceivedAt) : undefined;
    const lastReceivedAt = Math.max(serverReceivedAt ?? 0, counters.lastReceivedAt ?? 0);
    const quota = this.remote.quota();
    const problem = manualWebhookStatusProblem({
      suspended: this.remote.isSuspended(),
      view,
      endpointProblem: this.remote.problem(schedule.id),
      quotaExhausted: !!quota,
    });
    return {
      receiver,
      ...(view ? { url: view.url } : {}),
      hasSecret: view?.hasSecret ?? false,
      ...counters,
      ...limitMeta,
      ...(lastReceivedAt > 0 ? { lastReceivedAt } : {}),
      connected: this.remote.isConnected(),
      ...(problem ? { problem } : {}),
      ...(quota ? { quotaLimit: quota.limit, quotaResetAt: quota.resetAt } : {}),
    };
  }

  async setSecret(schedule: Schedule, pasted?: string): Promise<{ secret?: string }> {
    if (isPluginSource(schedule)) throw new Error('PLUGIN_EVENT_SOURCE');
    if (schedule.webhookTrigger?.source?.preset === 'github-app') throw new Error('GITHUB_APP_MANAGED_CONNECTION');
    const trigger = schedule.webhookTrigger;
    if (!trigger) throw new Error('Webhook trigger is not enabled for this schedule');
    const receiver = this.receiver();
    if (receiver === 'cloud' && this.remote) {
      const format = resolveScheduleWebhookFormat(trigger.source);
      const kind = format ? webhookSecretKind(format) : null;
      if (!kind) throw new Error('WEBHOOK_UNSIGNED');
      const secret = pasted ?? generateSecret(kind === 'hmac-whsec');
      if (!isValidWebhookSecret(kind, secret)) throw new Error('WEBHOOK_SECRET_INVALID');
      const remote = this.remote;
      await runDetached(() => remote.setSecret(schedule.id, secret));
      return pasted === undefined ? { secret } : {};
    }
    if (receiver !== 'local') throw new Error('WEBHOOK_ACCOUNT_REQUIRED');
    if (!this.platform.secureStorageAvailable()) throw new Error('CREDENTIAL_STORE_UNAVAILABLE');
    const secret = pasted ?? generateSecret(false);
    if (!isValidWebhookSecret('hmac-text', secret)) throw new Error('WEBHOOK_SECRET_INVALID');
    writeAtomically(this.secretFile(trigger.endpointId), this.platform.encryptString(secret).toString('base64'), this.platform.assertCurrent);
    this.secrets.set(trigger.endpointId, secret);
    return pasted === undefined ? { secret } : {};
  }

  async rotateUrl(schedule: Schedule): Promise<{ url: string }> {
    if (isPluginSource(schedule)) throw new Error('PLUGIN_EVENT_SOURCE');
    if (schedule.webhookTrigger?.source?.preset === 'github-app') throw new Error('GITHUB_APP_MANAGED_CONNECTION');
    if (!schedule.webhookTrigger) throw new Error('Webhook trigger is not enabled for this schedule');
    if (this.receiver() !== 'cloud' || !this.remote) throw new Error('WEBHOOK_ACCOUNT_REQUIRED');
    const remote = this.remote;
    return runDetached(() => remote.rotateUrl(schedule.id));
  }

  private urlFor(endpointId: string): string {
    return `http://127.0.0.1:${this.port}${PATH_PREFIX}${endpointId}`;
  }

  private dataPath(...parts: string[]): string {
    return path.join(this.platform.dataDir, ...parts);
  }

  private secretFile(endpointId: string): string {
    return this.dataPath('secrets', `${path.basename(endpointId)}.enc`);
  }

  private readSecret(endpointId: string): string | null {
    const cached = this.secrets.get(endpointId);
    if (cached) return cached;
    let raw: string | null;
    try {
      raw = readAtomicFileSync(this.secretFile(endpointId));
    } catch {
      return null;
    }
    if (raw === null) return null;
    try {
      const secret = this.platform.decryptString(Buffer.from(raw, 'base64'));
      this.secrets.set(endpointId, secret);
      return secret;
    } catch (error) {
      this.logger.warn?.('[schedule-webhook] secret unreadable', { error: String(error) });
      return null;
    }
  }

  private async refresh(): Promise<void> {
    const schedules = await this.scheduler.list();
    if (this.stopped) return;
    const next = new Map<string, Schedule>();
    for (const schedule of schedules) {
      if (schedule.webhookTrigger) next.set(schedule.webhookTrigger.endpointId, schedule);
    }
    for (const [endpointId, schedule] of this.byEndpoint) {
      const replacement = next.get(endpointId);
      const managed = isManagedWebhookSource(schedule.webhookTrigger?.source)
        || isManagedWebhookSource(replacement?.webhookTrigger?.source);
      const scopeChanged = managed && replacement?.id === schedule.id
        && !sameManagedWebhookScope(replacement.webhookTrigger ?? {}, schedule.webhookTrigger ?? {});
      if (replacement?.id !== schedule.id || scopeChanged) {
        this.secrets.delete(endpointId);
        this.platform.assertCurrent?.();
        fs.rmSync(this.secretFile(endpointId), { force: true });
        await this.queue.forget(schedule.id);
        continue;
      }
      if (managed && replacement.status !== 'active') {
        await this.queue.discardQueued(schedule.id);
      }
      const resumed = schedule.status !== 'active' && replacement.status === 'active';
      const maxRunsChanged = replacement.webhookTrigger?.maxRuns !== schedule.webhookTrigger?.maxRuns;
      if (resumed || maxRunsChanged) {
        await this.queue.resetDispatched(schedule.id);
      }
    }
    this.byEndpoint = next;
    const trackedPrs = new Set<string>();
    for (const schedule of schedules) {
      if (schedule.status !== 'active') continue;
      for (const rule of schedulePrTriggers(schedule)) {
        if (isGithubPrTriggerUrl(rule.url)) trackedPrs.add(rule.url.toLowerCase());
      }
    }
    this.trackedGithubPrUrls = trackedPrs;
    if (this.releasePluginEvents) setPluginEventSubscriptions(pluginEventSubscriptions(schedules));
    if (this.options.local) {
      const addressable = [...next.values()].some((schedule) => !isManagedWebhookSource(schedule.webhookTrigger?.source));
      if (addressable) await this.openServer();
      else await this.closeServer();
      return;
    }
    if (this.receiver() === 'cloud') await this.remote?.sync(schedules);
    else this.remote?.pause();
    this.reconcileGithubPrHealth();
  }

  private canRearm(): boolean {
    try {
      this.platform.assertCurrent?.();
      return true;
    } catch {
      return false;
    }
  }

  private reconcileGithubPrHealth(checkUnverified = false): void {
    if (this.stopped) return;
    const nextHealthy = new Set<string>();
    const degraded: string[] = [];
    for (const url of this.trackedGithubPrUrls) {
      if (this.githubEventsHealthy(url)) nextHealthy.add(url);
      else if (checkUnverified || this.healthyGithubPrUrls.has(url)) degraded.push(url);
    }
    this.healthyGithubPrUrls = nextHealthy;
    if (degraded.length > 0 && this.canRearm()) {
      runDetached(() => {
        void this.scheduler.rearmDeferredPrSchedules(degraded).catch((error) => {
          this.logger.warn?.('[schedule-webhook] failed to rearm deferred PR schedules', { error: String(error) });
        });
      });
    }
  }

  async acceptPluginEvent(
    plugin: string,
    published: PluginPublishedEvent,
    assertBeforeAccept?: () => void,
  ): Promise<PluginEventPublishResult> {
    return runDetached(async () => {
      if (this.stopped) throw new Error('schedule webhook host is stopped');
      let accepted = 0;
      let matched = 0;
      let duplicates = 0;
      const schedules = await this.scheduler.list({ status: 'active' });
      assertBeforeAccept?.();
      for (const schedule of schedules) {
        if (this.stopped) throw new Error('schedule webhook host is stopped');
        const trigger = schedule.webhookTrigger;
        if (trigger?.source?.preset !== 'plugin' || !trigger.source.sources.some((item) => item.plugin === plugin)) continue;
        const result = await this.queue.acceptPlugin(schedule.id, plugin, published, trigger.endpointId, assertBeforeAccept);
        if (result === 'filtered') continue;
        matched += 1;
        if (result === 'queued') accepted += 1;
        if (result === 'duplicate') duplicates += 1;
      }
      return { accepted, duplicate: matched > 0 && duplicates === matched };
    });
  }

  private async acceptGithubBatch(batch: RemoteWebhookBatch, isCurrent: () => boolean): Promise<void> {
    for (const schedule of await this.scheduler.list({ status: 'active' })) {
      if (!isCurrent() || this.stopped) return;
      const trigger = schedule.webhookTrigger;
      if (trigger?.source?.preset !== 'github-app') continue;
      const repositories = new Set(trigger.source.repositories.map(repo => repo.toLowerCase()));
      const itemNumber = trigger.source.number;
      const events = batch.events.filter(event => event.repository && repositories.has(event.repository.toLowerCase())
        && (itemNumber === undefined || event.number === itemNumber)
        && scheduleWebhookEventMatches(trigger.events, event));
      if (!events.length) continue;
      if (!this.remote?.canDeliverGithub(schedule.id)) throw new Error('GitHub automation subscription is not reconciled');
      await this.queue.acceptBatch(schedule.id, events, batch.omitted, trigger.endpointId);
    }
  }

  private async acceptBatch(batch: RemoteWebhookBatch): Promise<void> {
    if (this.remote?.problem(batch.scheduleId) === 'released') return;
    const schedule = [...this.byEndpoint.values()].find((candidate) => candidate.id === batch.scheduleId);
    if (!schedule?.webhookTrigger) return;
    if (this.remote && !this.remote.canDeliver(batch.scheduleId)) throw new Error('Webhook endpoint is not reconciled');
    if (this.remote && this.remote.view(batch.scheduleId)?.id !== batch.endpointId) return;
    await this.queue.acceptBatch(schedule.id, batch.events, batch.omitted, schedule.webhookTrigger.endpointId);
  }

  private async openServer(): Promise<void> {
    if (this.server) return;
    const server = createServer((req, res) => runDetached(() => this.handle(req, res)));
    server.requestTimeout = 15_000;
    server.headersTimeout = 10_000;
    const listen = (port: number) => new Promise<void>((resolve, reject) => {
      this.platform.assertCurrent?.();
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    try {
      await listen(this.port ?? 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
      this.logger.warn?.('[schedule-webhook] previous port busy, picking a new one', { port: this.port });
      await listen(0);
    }
    if (this.stopped) {
      server.close();
      return;
    }
    this.server = server;
    const address = server.address();
    this.port = typeof address === 'object' && address ? address.port : undefined;
    if (this.port) await this.queue.setPort(this.port);
    this.logger.info?.('[schedule-webhook] listening', { port: this.port });
  }

  private closeServer(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return Promise.resolve();
    return new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const reply = (status: number) => {
      if (!res.writableEnded) res.writeHead(status).end();
    };
    const pathname = (req.url ?? '').split('?')[0] ?? '';
    if (req.method !== 'POST' || !pathname.startsWith(PATH_PREFIX)) {
      reply(404);
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reply(413);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (res.writableEnded) return;
      void this.deliver({
        endpointId: pathname.slice(PATH_PREFIX.length),
        headers: req.headers,
        body: Buffer.concat(chunks),
      }).then((outcome) => reply(STATUS_BY_OUTCOME[outcome]), (error) => {
        this.logger.warn?.('[schedule-webhook] delivery failed', { error: String(error) });
        reply(503);
      });
    });
  }
}
