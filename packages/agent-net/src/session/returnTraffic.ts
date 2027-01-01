import {
  DL_VOICE_CALL_EVENT_CHANNEL, FILE_BROWSER_EVENT_CHANNEL, MAKER_EVENT_BATCH_CHANNEL, PUSH_FORWARD_ALLOWLIST,
  diagnosticChannel, diagnosticRef, type InvokeResultPayload,
} from '@cindy/device-link';

export const RETURN_TRAFFIC_LOG_SCOPE = 'agent-net-traffic';
const WINDOW_MS = 30_000;
const TOP_CHANNELS = 8;
const MAX_ROUTES = 4;
const MAX_REVERSIBLE_REPLIES = 4096;
const DIRECT_PUSH_CHANNELS = new Set<string>([DL_VOICE_CALL_EVENT_CHANNEL, FILE_BROWSER_EVENT_CHANNEL, MAKER_EVENT_BATCH_CHANNEL]);

type TrafficPath = 'direct' | 'relay' | 'unknown';
export type ReturnTrafficKind = 'full' | 'delta' | 'notModified' | 'failed' | 'push' | 'refused';

type Counts = { approxBytes: number; undersized?: number; unsent?: number } & Partial<Record<ReturnTrafficKind, number>>;

interface RouteTraffic {
  dst: string;
  path: TrafficPath;
  maxWaitingBytes: number;
  maxBufferedBytes: number;
  channels: Map<string, Counts>;
}

export interface ReturnTrafficSample {
  dst: string;
  path: 'direct' | 'relay' | null | undefined;
  channel: string | undefined;
  kind: ReturnTrafficKind;
  approxBytes: number;
  sizeTruncated: boolean;
  waitingBytes: number;
  bufferedBytes: number;
  requestId?: string;
}

export function returnTrafficKind(payload: InvokeResultPayload): ReturnTrafficKind {
  if (!payload.ok) return 'failed';
  if (payload.transfer?.notModified) return 'notModified';
  return payload.transfer?.delta ? 'delta' : 'full';
}

function channelLabel(channel: string | undefined): string {
  if (!channel) return 'unknown';
  return PUSH_FORWARD_ALLOWLIST.has(channel) || DIRECT_PUSH_CHANNELS.has(channel) ? channel : diagnosticChannel(channel);
}

function add(into: Counts, from: Counts): void {
  for (const key of Object.keys(from) as Array<keyof Counts>) into[key] = (into[key] ?? 0) + (from[key] ?? 0);
}

export class ReturnTrafficSummary {
  private readonly routes = new Map<string, RouteTraffic>();
  private readonly replies = new Map<string, () => void>();
  private droppedBeforeRecord: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private startedAt = 0;

  constructor(private readonly emit: (line: string) => void) {}

  record(sample: ReturnTrafficSample): void {
    const route = this.route(diagnosticRef(sample.dst), sample.path ?? 'unknown');
    route.maxWaitingBytes = Math.max(route.maxWaitingBytes, sample.waitingBytes);
    route.maxBufferedBytes = Math.max(route.maxBufferedBytes, sample.bufferedBytes);
    const channel = channelLabel(sample.channel);
    let counts = route.channels.get(channel);
    if (!counts) route.channels.set(channel, counts = { approxBytes: 0 });
    counts.approxBytes += sample.approxBytes;
    counts[sample.kind] = (counts[sample.kind] ?? 0) + 1;
    if (sample.sizeTruncated) counts.undersized = (counts.undersized ?? 0) + 1;
    if (sample.requestId !== undefined) {
      const key = `${sample.dst}\u0000${sample.requestId}`;
      this.remember(key, counts, sample);
      if (this.droppedBeforeRecord === key) this.unsent(sample.dst, sample.requestId);
      this.droppedBeforeRecord = undefined;
    }
    if (this.timer) return;
    this.startedAt = performance.now();
    this.timer = setTimeout(() => this.flush(), WINDOW_MS);
    (this.timer as { unref?: () => void }).unref?.();
  }

  unsent(dst: string, requestId: string): void {
    try {
      const key = `${dst}\u0000${requestId}`;
      const undo = this.replies.get(key);
      this.droppedBeforeRecord = undo ? undefined : key;
      undo?.();
      this.replies.delete(key);
    } catch { }
  }

  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const elapsedMs = Math.round(performance.now() - this.startedAt);
    const routes = [...this.routes.values()];
    this.routes.clear();
    this.replies.clear();
    this.droppedBeforeRecord = undefined;
    for (const { dst, path, maxWaitingBytes, maxBufferedBytes, channels } of routes) {
      const ranked = [...channels].sort((a, b) => b[1].approxBytes - a[1].approxBytes);
      const total: Counts = { approxBytes: 0 };
      for (const [, counts] of ranked) add(total, counts);
      const rest = ranked.slice(TOP_CHANNELS);
      const omitted: Counts = { approxBytes: 0 };
      for (const [, counts] of rest) add(omitted, counts);
      try { this.emit(`agent-net return traffic ${JSON.stringify({
        dst, path, elapsedMs, maxWaitingBytes, maxBufferedBytes, total,
        channels: Object.fromEntries(ranked.slice(0, TOP_CHANNELS)),
        ...(rest.length ? { omitted: { channels: rest.length, ...omitted } } : {}),
      })}`); }
      catch { }
    }
  }

  private remember(key: string, counts: Counts, { kind, approxBytes, sizeTruncated }: ReturnTrafficSample): void {
    if (this.replies.size >= MAX_REVERSIBLE_REPLIES) this.replies.delete(this.replies.keys().next().value!);
    this.replies.set(key, () => {
      counts.approxBytes -= approxBytes;
      counts[kind]! -= 1;
      if (sizeTruncated) counts.undersized! -= 1;
      counts.unsent = (counts.unsent ?? 0) + 1;
    });
  }

  private route(ref: string, path: TrafficPath): RouteTraffic {
    const known = this.routes.get(`${ref}:${path}`);
    if (known) return known;
    const dst = this.routes.size < MAX_ROUTES ? ref : 'other';
    const key = `${dst}:${path}`;
    let route = this.routes.get(key);
    if (!route) this.routes.set(key, route = { dst, path, maxWaitingBytes: 0, maxBufferedBytes: 0, channels: new Map() });
    return route;
  }
}
