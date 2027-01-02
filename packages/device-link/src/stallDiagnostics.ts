import { REMOTE_INVOKE_ALLOWLIST } from './allowlist.js';
import type { InvokePayload } from './protocol.js';
import { parseSharedTaskPeer } from './sharedTaskPeer.js';
import { parseProviderSharePeer } from './providerSharePeer.js';
import { REMOTE_AGENT_CHANNEL } from './remoteAgent.js';

export const PROVIDER_SHARE_INSIGHTS_DIAGNOSTIC_CHANNEL = 'provider-share:insights:v1';

export function diagnosticChannel(channel: string): string {
  return channel === PROVIDER_SHARE_INSIGHTS_DIAGNOSTIC_CHANNEL || REMOTE_INVOKE_ALLOWLIST.has(channel)
    ? channel : 'unknown';
}

export function shortDeviceRef(id: string | null | undefined): string {
  if (!id) return 'unknown';
  const split = id.lastIndexOf('-');
  if (split > 0 && split <= 48) {
    const tail = id.slice(split + 1);
    if (/^[a-f\d]{16,}$/i.test(tail)) return id.slice(0, split + 1) + tail.slice(0, 8);
  }
  return id.slice(0, 8);
}

export function diagnosticRef(id: string | undefined): string {
  id = id && (parseSharedTaskPeer(id)?.deviceId ?? parseProviderSharePeer(id)?.deviceId ?? id);
  return id && /^[a-z\d-]{8,128}$/i.test(id) ? shortDeviceRef(id) : 'unknown';
}

export function diagnosticRequestRef(id: string | undefined): string {
  return id && /^s[a-z0-9]{8,10}-[a-z0-9]{1,8}$/.test(id) ? id.slice(-8) : diagnosticRef(id);
}

export function isInteractionDiagnosticChannel(channel: string | undefined): boolean {
  return channel === 'local-db:messages:view' || channel === 'local-db:messages:nav-index' || channel === 'maker:close-session';
}

const RESOURCE_COLLECTIONS = new Set([
  'teammates', 'bot-groups', 'plugins', 'plugin-results', 'plugin-identities', 'mail-messages', 'cindy-make',
  'companion-import', 'pi-kernel', 'maker-memory', 'skills', 'session-import',
]);

export function diagnosticOperation(payload: InvokePayload): string {
  if (payload.channel === REMOTE_AGENT_CHANNEL) {
    const input = payload.args?.[0];
    if (!input || typeof input !== 'object') return 'other-remote-agent';
    const { op, method } = input as { op?: unknown; method?: unknown };
    switch (op) {
      case 'caps': case 'open': case 'poll': case 'upload': case 'reply': case 'push': case 'close':
      case 'allocate': case 'direct-locate': case 'direct-switch': case 'direct-release':
        return op;
      case 'call':
        switch (method) {
          case 'send': case 'steer': case 'abort': case 'requestGracefulStop': case 'setModel':
            return `call:${method}`;
          default: return 'call:other';
        }
      default: return 'other-remote-agent';
    }
  }
  const { channel } = payload;
  const collection = diagnosticResourceCollection(payload);
  if (!collection) return diagnosticChannel(channel);
  if (channel !== 'maker:remote-resources:invoke') return `${channel}:${collection}`;
  const action = (payload.args?.[0] as { actionId?: unknown } | undefined)?.actionId;
  return `${channel}:${collection}:${action === 'management:snapshot' || action === 'management:ui-consent' ? action : 'other'}`;
}

export function diagnosticResourceCollection(payload: InvokePayload): string | undefined {
  const { channel } = payload;
  if (channel !== 'maker:remote-resources:list' && channel !== 'maker:remote-resources:get'
    && channel !== 'maker:remote-resources:invoke') return undefined;
  const request = payload.args?.[0] as { ref?: { collectionId?: unknown }; collectionId?: unknown } | undefined;
  const id = channel === 'maker:remote-resources:get' ? request?.ref?.collectionId : request?.collectionId;
  return typeof id === 'string' && RESOURCE_COLLECTIONS.has(id) ? id : 'other';
}

type RelayTrafficCounts = { firstFrames: number; replayFrames: number; beforeWriteTimeouts: number };

type InteractionCounts = {
  completed: number;
  failed: number;
  timeout: number;
  slowCompleted: number;
  maxAdmissionMs: number;
  maxRequestMs: number;
};
type InteractionPath = 'direct' | 'relay' | 'unknown';
const MAX_INTERACTION_GROUPS = 8;

export class StallDiagnostics {
  private readonly interactions = new Map<string, {
    dst: string;
    path: InteractionPath;
    channels: Map<string, InteractionCounts>;
  }>();
  private readonly samples = new Map<string, number>();
  private sequence = 0;
  private readonly instance = Math.random().toString(16).slice(2, 10);
  private readonly omitted = new Map<string, number>();
  private readonly relayTraffic = new Map<string, RelayTrafficCounts>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly emit: (message: string) => void) {}

  private armFlush(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), 30_000);
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  countInteraction(
    destination: string, path: InteractionPath, channel: string,
    outcome: 'completed' | 'failed' | 'timeout', admissionMs: number, requestMs: number,
  ): void {
    if (!isInteractionDiagnosticChannel(channel)) return;
    let dst = diagnosticRef(destination);
    if (this.interactions.size >= MAX_INTERACTION_GROUPS && !this.interactions.has(`${dst}:${path}`)) dst = 'other';
    const key = `${dst}:${path}`;
    let group = this.interactions.get(key);
    if (!group) {
      group = { dst, path, channels: new Map() };
      this.interactions.set(key, group);
    }
    const counts = group.channels.get(channel) ?? {
      completed: 0, failed: 0, timeout: 0, slowCompleted: 0, maxAdmissionMs: 0, maxRequestMs: 0,
    };
    counts[outcome]++;
    if (outcome === 'completed' && admissionMs + requestMs >= 1_000) counts.slowCompleted++;
    counts.maxAdmissionMs = Math.max(counts.maxAdmissionMs, admissionMs);
    counts.maxRequestMs = Math.max(counts.maxRequestMs, requestMs);
    group.channels.set(channel, counts);
    this.armFlush();
  }

  countRelayTraffic(channel: string, event: keyof RelayTrafficCounts, count = 1): void {
    let counts = this.relayTraffic.get(channel);
    if (!counts) {
      counts = { firstFrames: 0, replayFrames: 0, beforeWriteTimeouts: 0 };
      this.relayTraffic.set(channel, counts);
    }
    counts[event] += count;
    this.armFlush();
  }

  record(stage: 'admission' | 'request' | 'decode' | 'receive' | 'path' | 'ack' | 'execution' | 'send' | 'encode' | 'heartbeat' | 'heartbeat-summary', fields: Record<string, unknown>, details?: () => Record<string, unknown>): void {
    try {
      this.armFlush();
      const key = (stage === 'execution' || stage === 'request') && typeof fields.channel === 'string' && isInteractionDiagnosticChannel(fields.channel)
        ? `${stage}:${fields.channel}:${fields.outcome}`
        : stage === 'admission' ? `${stage}:${fields.reason}`
        : ['request', 'execution', 'send', 'heartbeat'].includes(stage) ? `${stage}:${fields.outcome}` : stage;
      const count = this.samples.get(key) ?? 0;
      this.samples.set(key, count + 1);
      if (count >= 4) { this.omitted.set(key, (this.omitted.get(key) ?? 0) + 1); return; }
      const event = ++this.sequence;
      const entries = Object.entries(details ? { ...fields, ...details() } : fields).flatMap(([key, value]) =>
        JSON.stringify(value ?? null).length > 1200 && value && typeof value === 'object' && !Array.isArray(value)
          ? Object.entries(value).map(([child, v]) => [`${key}.${child}`, v] as const) : [[key, value] as const]);
      let data: Record<string, unknown> = {};
      const pieces: Record<string, unknown>[] = [];
      const write = () => { pieces.push(data); data = {}; };
      for (const [key, value] of entries) {
        if (Object.keys(data).length && JSON.stringify({ ...data, [key]: value }).length > 1600) write();
        data[key] = value;
      }
      write();
      pieces.forEach((piece, index) => this.emit(`device-link diagnostic ${JSON.stringify({
        stage, instance: this.instance, event, part: index + 1, parts: pieces.length, ...piece,
      })}`));
    } catch { }
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const interactions = [...this.interactions.values()];
    this.interactions.clear();
    for (const { dst, path, channels } of interactions) {
      try { this.emit(`device-link diagnostic ${JSON.stringify({
        stage: 'interaction-summary', instance: this.instance, dst, path, channels: Object.fromEntries(channels),
      })}`); }
      catch { }
    }
    const traffic = [...this.relayTraffic];
    this.relayTraffic.clear();
    if (traffic.some(([, counts]) => counts.replayFrames || counts.beforeWriteTimeouts)) {
      const totalCount = (counts: RelayTrafficCounts) => counts.firstFrames + counts.replayFrames + counts.beforeWriteTimeouts;
      traffic.sort(([, a], [, b]) => totalCount(b) - totalCount(a));
      const omitted = traffic.slice(10).reduce((total, [, counts]) => ({
        firstFrames: total.firstFrames + counts.firstFrames,
        replayFrames: total.replayFrames + counts.replayFrames,
        beforeWriteTimeouts: total.beforeWriteTimeouts + counts.beforeWriteTimeouts,
      }), { firstFrames: 0, replayFrames: 0, beforeWriteTimeouts: 0 });
      try { this.emit(`device-link diagnostic ${JSON.stringify({
        stage: 'relay-traffic', instance: this.instance, channels: Object.fromEntries(traffic.slice(0, 10)), omitted,
      })}`); }
      catch { }
    }
    if (this.omitted.size) {
      try { this.emit(`device-link diagnostic ${JSON.stringify({ stage: 'suppressed', instance: this.instance, counts: Object.fromEntries(this.omitted) })}`); }
      catch { }
    }
    this.samples.clear();
    this.omitted.clear();
  }
}

const MAX_PENDING_PING_TIMESTAMPS = 8;
const HEARTBEAT_TIMER_DRIFT_WARN_MS = 1_000;
const HEARTBEAT_WALL_DRIFT_WARN_MS = 5_000;

export class RelayHeartbeatMeasurements {
  lastRelayRttMs: number | null = null;
  private readonly sentAt: number[] = [];
  private untrackedPongs = 0;
  private latestEvictedPingAt = 0;
  private readonly recentRttMs: number[] = [];
  private readonly samples: number[] = [];
  private overdue = 0;
  private dropped = 0;
  private driftCount = 0;
  private maxDriftMs = 0;
  private maxWallDriftMs = 0;
  private readonly summaryTimer: ReturnType<typeof setInterval>;

  constructor(private readonly diagnostics: StallDiagnostics) {
    this.summaryTimer = setInterval(() => this.flushSummary(), 5 * 60_000);
    (this.summaryTimer as unknown as { unref?: () => void }).unref?.();
  }

  stop(): void {
    this.flushSummary();
    clearInterval(this.summaryTimer);
  }

  get oldestPendingPingAt(): number | undefined {
    return this.untrackedPongs > 0 ? this.latestEvictedPingAt : this.sentAt[0];
  }

  get recentRelayRttMs(): readonly number[] {
    return this.recentRttMs;
  }

  recordTimerDrift(driftMs: number, wallDriftMs: number, intervalMs: number): void {
    const monoDrift = Math.max(0, Math.round(driftMs));
    const wallDrift = Math.max(0, Math.round(wallDriftMs));
    if (monoDrift > this.maxDriftMs) this.maxDriftMs = monoDrift;
    if (wallDrift > this.maxWallDriftMs) this.maxWallDriftMs = wallDrift;
    if (monoDrift >= HEARTBEAT_TIMER_DRIFT_WARN_MS || wallDrift >= HEARTBEAT_WALL_DRIFT_WARN_MS) {
      this.driftCount++;
      this.diagnostics.record('heartbeat', {
        outcome: 'timer-drift',
        driftMs: monoDrift,
        wallDriftMs: wallDrift,
        intervalMs,
      });
    }
  }

  sentPing(now: number): void {
    const oldest = this.sentAt[0];
    if (oldest !== undefined) {
      this.overdue++;
      this.diagnostics.record('heartbeat', {
        outcome: 'overdue', oldestTrackedAgeMs: Math.round(now - oldest),
        pending: this.sentAt.length + this.untrackedPongs, untracked: this.untrackedPongs,
      });
    }
    if (this.sentAt.length === MAX_PENDING_PING_TIMESTAMPS) {
      this.latestEvictedPingAt = this.sentAt.shift()!;
      this.untrackedPongs++;
      this.dropped++;
    }
    this.sentAt.push(now);
  }

  cancelPing(sentAt: number): void {
    if (this.sentAt[this.sentAt.length - 1] === sentAt) this.sentAt.pop();
  }

  receivedPong(now: number): void {
    if (this.untrackedPongs > 0) {
      this.untrackedPongs--;
      return;
    }
    const oldest = this.sentAt.shift();
    if (oldest === undefined) return;
    const rttMs = Math.max(0, Math.round(now - oldest));
    this.lastRelayRttMs = rttMs;
    this.samples.push(rttMs);
    this.recentRttMs.push(rttMs);
    if (this.recentRttMs.length > 5) this.recentRttMs.shift();
    if (rttMs >= 3_000) {
      this.diagnostics.record('heartbeat', { outcome: 'slow', rttMs, pending: this.sentAt.length });
    }
  }

  private flushSummary(): void {
    const count = this.samples.length;
    if (!count && !this.overdue && !this.dropped && !this.driftCount) return;
    this.samples.sort((a, b) => a - b);
    const medianMs = count
      ? Math.round((this.samples[Math.floor((count - 1) / 2)] + this.samples[Math.floor(count / 2)]) / 2)
      : null;
    const summary = {
      samples: count,
      medianMs,
      maxMs: this.samples[count - 1] ?? null,
      overdue: this.overdue,
      dropped: this.dropped,
      ...(this.maxDriftMs > 0 || this.driftCount > 0 || this.maxWallDriftMs > 0
        ? { driftCount: this.driftCount, maxDriftMs: this.maxDriftMs, maxWallDriftMs: this.maxWallDriftMs }
        : {}),
    };
    this.samples.length = 0;
    this.overdue = 0;
    this.dropped = 0;
    this.driftCount = 0;
    this.maxDriftMs = 0;
    this.maxWallDriftMs = 0;
    this.diagnostics.record('heartbeat-summary', summary);
  }
}
