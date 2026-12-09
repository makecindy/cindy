import crypto from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import https from 'node:https';
import {
  isAllowedDesktopIceProbeHost,
  parseDesktopIceHostPort,
  type DesktopIceNode,
  type DesktopIceNodeCatalog,
  type RemoteDesktopIceNodeProbe,
  type RemoteDesktopIceProbeReport,
} from '@cindy/device-link';
import { loadDesktopIceNodes } from './iceConfig.js';

const STUN_BINDING_REQUEST = 0x0001;
const STUN_MAGIC_COOKIE = 0x2112a442;
const STUN_ATTR_SOFTWARE = 0x8022;
const UDP_ECHO_MAGIC = Buffer.from('CNDYUDP1', 'ascii');
const BIG_UDP_BYTES = 1200;
const STUN_PROBE_COUNT = 4;
const STUN_PROBE_INTERVAL_MS = 60;
const STUN_PROBE_TIMEOUT_MS = 1_000;
const HTTPS_PROBE_TIMEOUT_MS = 1_200;
const PROBE_CONCURRENCY = 12;
const FRESH_PROBE_AGE_MS = 60_000;
const MAX_CACHED_PROBE_AGE_MS = 600_000;
const BACKGROUND_REFRESH_INTERVAL_MS = 120_000;

export interface DesktopNodeProbeMeasurement {
  probe: RemoteDesktopIceNodeProbe;
  proxiedHint: boolean;
}

export interface DesktopViewerIceProbeSnapshot {
  catalog: DesktopIceNodeCatalog;
  report: RemoteDesktopIceProbeReport;
  proxiedHint: boolean;
  networkGeneration: number;
}

export function isFakeIpAddress(address: string): boolean {
  const match = /^198\.(18|19)\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  return (
    match !== null &&
    Number(match[2]) <= 255 &&
    Number(match[3]) <= 255
  );
}

export function buildStunBindingPacket(txnId: Buffer, padToBytes?: number): Buffer {
  if (padToBytes !== undefined && padToBytes >= 24 && padToBytes % 4 === 0) {
    const attrLen = padToBytes - 24;
    const packet = Buffer.alloc(padToBytes, 0);
    packet.writeUInt16BE(STUN_BINDING_REQUEST, 0);
    packet.writeUInt16BE(padToBytes - 20, 2);
    packet.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
    txnId.copy(packet, 8, 0, 12);
    packet.writeUInt16BE(STUN_ATTR_SOFTWARE, 20);
    packet.writeUInt16BE(attrLen, 22);
    packet.fill(0x20, 24, padToBytes);
    return packet;
  }
  const packet = Buffer.alloc(20, 0);
  packet.writeUInt16BE(STUN_BINDING_REQUEST, 0);
  packet.writeUInt16BE(0, 2);
  packet.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  txnId.copy(packet, 8, 0, 12);
  return packet;
}

export function matchesStunTransaction(packet: Buffer, txnId: Buffer): boolean {
  return (
    packet.length >= 20 &&
    packet.readUInt32BE(4) === STUN_MAGIC_COOKIE &&
    packet.subarray(8, 20).equals(txnId)
  );
}

export function buildUdpEchoPacket(nonce: Buffer): Buffer {
  const packet = Buffer.alloc(BIG_UDP_BYTES, 0);
  UDP_ECHO_MAGIC.copy(packet, 0);
  nonce.copy(packet, 8, 0, 8);
  return packet;
}

export function matchesUdpEchoPacket(packet: Buffer, nonce: Buffer): boolean {
  return (
    packet.length >= BIG_UDP_BYTES &&
    packet.subarray(0, 8).equals(UDP_ECHO_MAGIC) &&
    packet.subarray(8, 16).equals(nonce)
  );
}

function medianInt(values: readonly number[]): number | undefined {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value =
    sorted.length % 2 === 1
      ? sorted[mid]!
      : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return Math.max(0, Math.min(10_000, Math.round(value)));
}

function jitterInt(values: readonly number[], center: number): number | undefined {
  if (values.length < 2) return 0;
  let total = 0;
  for (const v of values) total += Math.abs(v - center);
  return Math.max(0, Math.min(5_000, Math.round(total / values.length)));
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function probeHttpsOnce(
  url: string,
  agent: https.Agent,
  signal?: AbortSignal,
): Promise<number | null> {
  if (signal?.aborted) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.pathname !== '/probe' ||
    !isAllowedDesktopIceProbeHost(parsed.hostname)
  )
    return null;
  return new Promise((resolve) => {
    const started = performance.now();
    let settled = false;
    const finish = (value: number | null) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const req = https.request(
      parsed,
      {
        method: 'GET',
        agent,
        timeout: HTTPS_PROBE_TIMEOUT_MS,
        headers: {
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        res.resume();
        res.once('end', () => {
          if (status >= 200 && status < 300) {
            finish(Math.max(0, Math.min(10_000, Math.round(performance.now() - started))));
          } else {
            finish(null);
          }
        });
      },
    );
    const onAbort = () => {
      req.destroy();
      finish(null);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('timeout', () => {
      req.destroy();
      finish(null);
    });
    req.on('error', () => finish(null));
    req.end();
  });
}

async function probeUdpNode(
  node: DesktopIceNode,
  signal?: AbortSignal,
): Promise<{
  udpMs?: number;
  udpLoss?: number;
  udpJitterMs?: number;
  bigUdpOk?: boolean;
  proxiedHint: boolean;
}> {
  const stun = parseDesktopIceHostPort(node.probe.stun);
  if (!stun) return { proxiedHint: false };
  const echo = node.probe.udpEcho ? parseDesktopIceHostPort(node.probe.udpEcho) : null;
  let stunResolved: { address: string; family: number };
  try {
    stunResolved = await dns.lookup(stun.host);
  } catch {
    return { proxiedHint: false };
  }
  if (signal?.aborted) return { proxiedHint: false };
  const proxiedHint = stunResolved.family === 4 && isFakeIpAddress(stunResolved.address);
  let echoResolved: { address: string; family: number } | null = null;
  if (echo) {
    if (echo.host === stun.host) {
      echoResolved = stunResolved;
    } else {
      try {
        echoResolved = await dns.lookup(echo.host);
      } catch {
        echoResolved = null;
      }
    }
  }
  if (signal?.aborted) return { proxiedHint };

  const socketType = stunResolved.family === 6 ? 'udp6' : 'udp4';
  const socket = dgram.createSocket(socketType);
  const pendingStun = new Map<string, { sentAt: number; resolve: (rtt: number | null) => void }>();
  let bigPending: {
    mode: 'echo' | 'stun';
    token: Buffer;
    resolve: (ok: boolean) => void;
  } | null = null;

  const cleanup = () => {
    for (const entry of pendingStun.values()) entry.resolve(null);
    pendingStun.clear();
    if (bigPending) {
      const active = bigPending;
      bigPending = null;
      active.resolve(false);
    }
    try {
      socket.close();
    } catch {
    }
  };
  const onAbort = () => cleanup();
  signal?.addEventListener('abort', onAbort, { once: true });

  socket.on('error', () => cleanup());
  socket.on('message', (msg) => {
    const receivedAt = performance.now();
    if (msg.length >= 20 && msg.readUInt32BE(4) === STUN_MAGIC_COOKIE) {
      const key = msg.subarray(8, 20).toString('hex');
      const hit = pendingStun.get(key);
      if (hit) {
        pendingStun.delete(key);
        hit.resolve(Math.max(0, Math.round(receivedAt - hit.sentAt)));
        return;
      }
      if (bigPending?.mode === 'stun' && matchesStunTransaction(msg, bigPending.token)) {
        const hitBig = bigPending;
        bigPending = null;
        hitBig.resolve(true);
        return;
      }
    }
    if (bigPending?.mode === 'echo' && matchesUdpEchoPacket(msg, bigPending.token)) {
      const hitBig = bigPending;
      bigPending = null;
      hitBig.resolve(true);
    }
  });

  try {
    const stunPromises: Promise<number | null>[] = [];
    for (let i = 0; i < STUN_PROBE_COUNT; i++) {
      if (signal?.aborted) break;
      if (i > 0) await sleep(STUN_PROBE_INTERVAL_MS, signal);
      if (signal?.aborted) break;
      const txnId = crypto.randomBytes(12);
      const key = txnId.toString('hex');
      const packet = buildStunBindingPacket(txnId);
      const sentAt = performance.now();
      const attempt = new Promise<number | null>((resolve) => {
        const timer = setTimeout(() => {
          if (pendingStun.delete(key)) resolve(null);
        }, STUN_PROBE_TIMEOUT_MS);
        pendingStun.set(key, {
          sentAt,
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
        });
        socket.send(packet, stun.port, stunResolved.address, (err) => {
          if (err && pendingStun.delete(key)) {
            clearTimeout(timer);
            resolve(null);
          }
        });
      });
      stunPromises.push(attempt);
    }

    const bigPromise = new Promise<boolean>((resolve) => {
      if (signal?.aborted) {
        resolve(false);
        return;
      }
      const useEcho = Boolean(echo && echoResolved && echoResolved.family === stunResolved.family);
      const token = useEcho ? crypto.randomBytes(8) : crypto.randomBytes(12);
      const packet = useEcho
        ? buildUdpEchoPacket(token)
        : buildStunBindingPacket(token, BIG_UDP_BYTES);
      const targetPort = useEcho ? echo!.port : stun.port;
      const targetAddress = useEcho ? echoResolved!.address : stunResolved.address;
      const timer = setTimeout(() => {
        if (bigPending?.token === token) {
          bigPending = null;
          resolve(false);
        }
      }, STUN_PROBE_TIMEOUT_MS);
      bigPending = {
        mode: useEcho ? 'echo' : 'stun',
        token,
        resolve: (ok) => {
          clearTimeout(timer);
          resolve(ok);
        },
      };
      socket.send(packet, targetPort, targetAddress, (err) => {
        if (err && bigPending?.token === token) {
          bigPending = null;
          clearTimeout(timer);
          resolve(false);
        }
      });
    });

    const [rtts, bigUdpOk] = await Promise.all([Promise.all(stunPromises), bigPromise]);
    const validRtts = rtts.filter((rtt): rtt is number => rtt !== null);
    const udpLoss = Math.round(((STUN_PROBE_COUNT - validRtts.length) / STUN_PROBE_COUNT) * 100);
    const udpMs = medianInt(validRtts);
    const udpJitterMs = udpMs === undefined ? undefined : jitterInt(validRtts, udpMs);
    return {
      ...(udpMs === undefined ? {} : { udpMs }),
      udpLoss,
      ...(udpJitterMs === undefined ? {} : { udpJitterMs }),
      bigUdpOk,
      proxiedHint,
    };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    cleanup();
  }
}

export class DesktopIceProbeService {
  private agent: https.Agent | null = null;
  private readonly fetchCatalog: () => Promise<DesktopIceNodeCatalog | null>;
  private readonly measureNode: (
    node: DesktopIceNode,
    signal?: AbortSignal,
  ) => Promise<DesktopNodeProbeMeasurement>;
  private readonly now: () => number;
  private catalog: DesktopIceNodeCatalog | null = null;
  private catalogFetchedAt = 0;
  private probes = new Map<string, RemoteDesktopIceNodeProbe>();
  private probesUpdatedAt = 0;
  private proxiedHint = false;
  private networkGeneration = 1;
  private lastProbeStartedAt = 0;
  private inFlight: Promise<void> | null = null;
  private abortController: AbortController | null = null;
  private warmupTimer: ReturnType<typeof setInterval> | null = null;
  private shouldRunWarmup: (() => boolean) | null = null;

  constructor(options?: {
    fetchCatalog?: () => Promise<DesktopIceNodeCatalog | null>;
    measureNode?: (
      node: DesktopIceNode,
      signal?: AbortSignal,
    ) => Promise<DesktopNodeProbeMeasurement>;
    now?: () => number;
  }) {
    this.fetchCatalog = options?.fetchCatalog ?? (() => loadDesktopIceNodes());
    this.now = options?.now ?? (() => Date.now());
    this.measureNode =
      options?.measureNode ??
      (async (node, signal) => {
        const agent = this.ensureAgent();
        const udpFallback: Awaited<ReturnType<typeof probeUdpNode>> = { proxiedHint: false };
        const [udp, tlsMs] = await Promise.all([
          node.transports.includes('udp')
            ? probeUdpNode(node, signal)
            : Promise.resolve(udpFallback),
          (async () => {
            const first = await probeHttpsOnce(node.probe.https, agent, signal);
            if (first === null || signal?.aborted) return null;
            return probeHttpsOnce(node.probe.https, agent, signal);
          })(),
        ]);
        const probe: RemoteDesktopIceNodeProbe = {
          id: node.id,
          ...(udp.udpMs !== undefined ? { udpMs: udp.udpMs } : {}),
          ...(udp.udpLoss !== undefined ? { udpLoss: udp.udpLoss } : {}),
          ...(udp.udpJitterMs !== undefined ? { udpJitterMs: udp.udpJitterMs } : {}),
          ...(udp.bigUdpOk !== undefined ? { bigUdpOk: udp.bigUdpOk } : {}),
          ...(tlsMs === null ? {} : { tlsMs }),
        };
        return { probe, proxiedHint: udp.proxiedHint };
      });
  }

  get currentNetworkGeneration(): number {
    return this.networkGeneration;
  }

  invalidateNetwork(): void {
    this.networkGeneration += 1;
    this.probes.clear();
    this.probesUpdatedAt = 0;
    this.proxiedHint = false;
    this.lastProbeStartedAt = 0;
    this.abortController?.abort();
    this.abortController = null;
    this.inFlight = null;
  }

  startBackgroundWarmup(shouldRun: () => boolean): void {
    this.shouldRunWarmup = shouldRun;
    if (this.warmupTimer) return;
    this.warmupTimer = setInterval(() => {
      if (!this.shouldRunWarmup?.()) return;
      void this.triggerProbe(false);
    }, BACKGROUND_REFRESH_INTERVAL_MS);
    this.warmupTimer.unref?.();
  }

  private ensureAgent(): https.Agent {
    this.agent ??= new https.Agent({
      keepAlive: true,
      maxSockets: 16,
      maxFreeSockets: 8,
      timeout: HTTPS_PROBE_TIMEOUT_MS,
    });
    return this.agent;
  }

  dispose(): void {
    if (this.warmupTimer) {
      clearInterval(this.warmupTimer);
      this.warmupTimer = null;
    }
    this.shouldRunWarmup = null;
    this.abortController?.abort();
    this.abortController = null;
    this.inFlight = null;
    this.agent?.destroy();
    this.agent = null;
  }

  private buildReport(now = this.now()): RemoteDesktopIceProbeReport | undefined {
    if (this.probes.size === 0 || this.probesUpdatedAt <= 0) return undefined;
    const ageMs = Math.max(0, Math.round(now - this.probesUpdatedAt));
    if (ageMs > MAX_CACHED_PROBE_AGE_MS) return undefined;
    return {
      ageMs,
      nodes: [...this.probes.values()],
    };
  }

  getCachedReport(triggerWarmupIfStale = true): RemoteDesktopIceProbeReport | undefined {
    const now = this.now();
    const report = this.buildReport(now);
    if (
      triggerWarmupIfStale &&
      this.shouldRunWarmup?.() === true &&
      (!report || report.ageMs > FRESH_PROBE_AGE_MS)
    ) {
      void this.triggerProbe(false);
    }
    return report;
  }

  async probeReport(options?: {
    maxWaitMs?: number;
    refresh?: boolean;
    throttleMs?: number;
  }): Promise<RemoteDesktopIceProbeReport> {
    const now = this.now();
    const cached = this.buildReport(now);
    if (!options?.refresh && cached && cached.ageMs <= FRESH_PROBE_AGE_MS) {
      return cached;
    }
    if (
      options?.refresh &&
      options.throttleMs !== undefined &&
      this.lastProbeStartedAt > 0 &&
      now - this.lastProbeStartedAt < options.throttleMs &&
      cached
    ) {
      return cached;
    }
    const run = this.triggerProbe(options?.refresh === true);
    const maxWaitMs = options?.maxWaitMs ?? 600;
    if (maxWaitMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        run,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, maxWaitMs);
        }),
      ]);
      clearTimeout(timer);
    } else {
      await run;
    }
    return this.buildReport(this.now()) ?? { ageMs: 0, nodes: [] };
  }

  async getViewerProbeSnapshot(options?: {
    maxWaitMs?: number;
    refresh?: boolean;
  }): Promise<DesktopViewerIceProbeSnapshot | null> {
    const report = await this.probeReport({
      maxWaitMs: options?.maxWaitMs ?? 600,
      refresh: options?.refresh === true,
    });
    if (!this.catalog || this.catalog.nodes.length === 0) return null;
    return {
      catalog: this.catalog,
      report,
      proxiedHint: this.proxiedHint,
      networkGeneration: this.networkGeneration,
    };
  }

  private triggerProbe(forceRefreshCatalog: boolean): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const generation = this.networkGeneration;
    const controller = new AbortController();
    this.abortController = controller;
    this.lastProbeStartedAt = this.now();
    const task = this.runProbe(generation, forceRefreshCatalog, controller.signal).finally(() => {
      if (this.inFlight === task) this.inFlight = null;
      if (this.abortController === controller) this.abortController = null;
    });
    this.inFlight = task;
    return task;
  }

  private async runProbe(
    generation: number,
    forceRefreshCatalog: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const now = this.now();
    const catalogExpired =
      !this.catalog ||
      forceRefreshCatalog ||
      now - this.catalogFetchedAt >= this.catalog.ttlSec * 1000;
    if (catalogExpired) {
      const fetched = await this.fetchCatalog().catch(() => null);
      if (generation !== this.networkGeneration || signal.aborted) return;
      if (!fetched) {
        if (!this.catalog) return;
      } else {
        this.catalog = fetched;
        this.catalogFetchedAt = this.now();
      }
    }
    const catalog = this.catalog;
    if (!catalog || catalog.nodes.length === 0) return;

    const validIds = new Set(catalog.nodes.map((node) => node.id));
    for (const id of [...this.probes.keys()]) {
      if (!validIds.has(id)) this.probes.delete(id);
    }

    const queue = [...catalog.nodes];
    let cursor = 0;
    const workerCount = Math.min(PROBE_CONCURRENCY, queue.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < queue.length && !signal.aborted && generation === this.networkGeneration) {
        const node = queue[cursor++]!;
        try {
          const measured = await this.measureNode(node, signal);
          if (generation !== this.networkGeneration || signal.aborted) return;
          this.probes.set(node.id, measured.probe);
          this.probesUpdatedAt = this.now();
          if (measured.proxiedHint) this.proxiedHint = true;
        } catch {
        }
      }
    });
    await Promise.all(workers);
  }
}

export const desktopIceProbeService = new DesktopIceProbeService();
