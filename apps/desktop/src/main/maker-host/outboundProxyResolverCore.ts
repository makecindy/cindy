import {
  createEnvOutboundProxyResolver,
  hasProxyEnvConfig,
  parseOutboundProxyUrl,
  redactProxyUrlForLog,
  type OutboundProxyTarget,
} from '@cindy/anthropic-compat-proxy';

import { createMakerLogger } from './logger-adapter.js';

const log = createMakerLogger('outbound-proxy');

const SYSTEM_PROXY_CACHE_TTL_MS = 30 * 1000;

export interface ChromiumProxyVerdict {
  url: string | null;
  skippedUnsupported: boolean;
}

function selectChromiumProxyRoute(result: string): ChromiumProxyVerdict & { explicitDirect: boolean } {
  let socks5Fallback: string | null = null;
  let skippedUnsupported = false;
  for (const rawEntry of result.split(';')) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const spaceIdx = entry.indexOf(' ');
    const kind = (spaceIdx === -1 ? entry : entry.slice(0, spaceIdx)).toUpperCase();
    if (kind === 'DIRECT') {
      const explicitDirect = socks5Fallback === null && entry.toUpperCase() === 'DIRECT';
      return { url: socks5Fallback, skippedUnsupported, explicitDirect };
    }
    const hostPort = spaceIdx === -1 ? '' : entry.slice(spaceIdx + 1).trim();
    if (!hostPort) continue;
    if (kind === 'PROXY') return { url: `http://${hostPort}`, skippedUnsupported, explicitDirect: false };
    if (kind === 'SOCKS5') {
      socks5Fallback ??= `socks5://${hostPort}`;
      continue;
    }
    skippedUnsupported = true;
  }
  return { url: socks5Fallback, skippedUnsupported, explicitDirect: false };
}

export function parseChromiumProxyResult(result: string): ChromiumProxyVerdict {
  const { url, skippedUnsupported } = selectChromiumProxyRoute(result);
  return { url, skippedUnsupported };
}

export type OutboundPathUnknownReason =
  | 'resolve_timeout'
  | 'resolve_failed'
  | 'app_not_ready'
  | 'session_unavailable';

export type OutboundPathKind = 'proxy' | 'direct' | 'unsupported' | 'unknown';

export interface OutboundPathSnapshot {
  source: 'env' | 'system';
  kind: OutboundPathKind;
  proxy?: string;
  reason?: OutboundPathUnknownReason;
  upstream: string;
  at: number;
}

interface ProxyResolution {
  value: string | null;
  cliDirectAllowed?: boolean;
  unknownReason?: OutboundPathUnknownReason;
  skippedUnsupported?: boolean;
  cacheRevision?: number;
}

interface CachedResolution extends ProxyResolution {
  cacheRevision: number;
  expiresAt: number;
}

const SYSTEM_PROXY_CACHE_MAX_ENTRIES = 256;

export interface OutboundProxyResolverPorts {
  isAppReady(): boolean;
  getProxySession(): { resolveProxy(url: string): Promise<string> } | 'unsupported-platform' | null | undefined;
  systemProxyFailureDetail(error: unknown): string | undefined;
}

export interface CliProxyRoute {
  proxy: OutboundProxyTarget | null;
  cacheRevision?: number;
}

export function createOutboundProxyResolver(ports: OutboundProxyResolverPorts) {
  const systemProxyCache = new Map<string, CachedResolution>();
  const inFlightSystemProxy = new Map<string, Promise<ProxyResolution>>();
  const lastLoggedByOrigin = new Map<string, string>();
  let resolverGeneration = 0;
  let nextCacheRevision = 1;

  function originForLog(upstreamUrl: string): string {
    try {
      const u = new URL(upstreamUrl);
      return `${u.protocol}//${u.host}`;
    } catch {
      return upstreamUrl;
    }
  }

  function logIfChanged(upstreamUrl: string, source: 'env' | 'system', value: string | null, unresolved = false): void {
    const origin = originForLog(upstreamUrl);
    const rendered = unresolved ? 'unresolved' : value === null ? 'direct' : redactProxyUrlForLog(value);
    if (lastLoggedByOrigin.get(origin) === `${source}:${rendered}`) return;
    if (lastLoggedByOrigin.size >= SYSTEM_PROXY_CACHE_MAX_ENTRIES) lastLoggedByOrigin.clear();
    lastLoggedByOrigin.set(origin, `${source}:${rendered}`);
    log.info('outbound proxy resolved', { upstream: origin, source, proxy: rendered });
  }

  const SYSTEM_PROXY_RESOLVE_TIMEOUT_MS = 2000;
  const SYSTEM_PROXY_TIMEOUT_CACHE_TTL_MS = 5000;

  interface TimedProxyResolution {
    value: string | null;
    timedOut: boolean;
    skippedUnsupported: boolean;
    explicitDirect: boolean;
  }

  async function resolveProxyWithTimeout(
    ses: { resolveProxy(url: string): Promise<string> },
    upstreamUrl: string,
  ): Promise<TimedProxyResolution> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race<TimedProxyResolution>([
        ses.resolveProxy(upstreamUrl).then((result) => {
          const verdict = selectChromiumProxyRoute(result);
          return {
            value: verdict.url,
            timedOut: false,
            skippedUnsupported: verdict.skippedUnsupported,
            explicitDirect: verdict.explicitDirect,
          };
        }),
        new Promise<TimedProxyResolution>((resolve) => {
          timer = setTimeout(
            () => resolve({ value: null, timedOut: true, skippedUnsupported: false, explicitDirect: false }),
            SYSTEM_PROXY_RESOLVE_TIMEOUT_MS,
          );
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function resolveViaSystemProxy(upstreamUrl: string, caller: 'cli' | 'default'): Promise<ProxyResolution> {
    const cached = systemProxyCache.get(upstreamUrl);
    if (cached && cached.expiresAt > Date.now()) return cached;
    const existingFlight = inFlightSystemProxy.get(upstreamUrl);
    if (existingFlight) return existingFlight;
    if (systemProxyCache.size >= SYSTEM_PROXY_CACHE_MAX_ENTRIES) systemProxyCache.clear();
    if (!ports.isAppReady()) return { value: null, unknownReason: 'app_not_ready' };
    const ses = ports.getProxySession();
    if (ses === 'unsupported-platform') {
      return { value: null, unknownReason: 'session_unavailable', cliDirectAllowed: true };
    }
    if (!ses || typeof ses.resolveProxy !== 'function') {
      return { value: null, unknownReason: 'session_unavailable' };
    }
    const generation = resolverGeneration;
    const flight = (async (): Promise<ProxyResolution> => {
      let value: string | null = null;
      let unknownReason: OutboundPathUnknownReason | undefined;
      let skippedUnsupported = false;
      let explicitDirect = false;
      try {
        const resolved = await resolveProxyWithTimeout(ses, upstreamUrl);
        value = resolved.value;
        skippedUnsupported = resolved.skippedUnsupported;
        explicitDirect = resolved.explicitDirect;
        if (resolved.timedOut) {
          unknownReason = 'resolve_timeout';
          log.warn(caller === 'cli' ? 'system proxy resolution timed out' : 'system proxy resolution timed out — using direct connection', {
            upstream: originForLog(upstreamUrl),
            timeoutMs: SYSTEM_PROXY_RESOLVE_TIMEOUT_MS,
          });
        }
      } catch (error) {
        unknownReason = 'resolve_failed';
        const detail = ports.systemProxyFailureDetail(error);
        log.warn(caller === 'cli' ? 'system proxy resolution failed' : 'system proxy resolution failed — using direct connection', {
          upstream: originForLog(upstreamUrl),
          reason: unknownReason,
          ...(detail ? { detail } : {}),
        });
        value = null;
      }
      const result = { value, unknownReason, skippedUnsupported, cliDirectAllowed: explicitDirect };
      if (generation !== resolverGeneration) return result;
      const entry = {
        ...result,
        cacheRevision: nextCacheRevision++,
        expiresAt: Date.now() + (unknownReason ? SYSTEM_PROXY_TIMEOUT_CACHE_TTL_MS : SYSTEM_PROXY_CACHE_TTL_MS),
      };
      systemProxyCache.set(upstreamUrl, entry);
      return entry;
    })();
    inFlightSystemProxy.set(upstreamUrl, flight);
    try {
      return await flight;
    } finally {
      if (inFlightSystemProxy.get(upstreamUrl) === flight) {
        inFlightSystemProxy.delete(upstreamUrl);
      }
    }
  }

  let _envResolver: ((upstreamUrl: string) => string | null) | null = null;
  function envResolver(upstreamUrl: string): string | null {
    _envResolver ??= createEnvOutboundProxyResolver();
    return _envResolver(upstreamUrl);
  }

  const outboundPathByKey = new Map<string, OutboundPathSnapshot>();

  function recordOutboundPath(
    upstreamUrl: string,
    source: 'env' | 'system',
    value: string | null,
    opts: {
      unknownReason?: OutboundPathUnknownReason;
      skippedUnsupported?: boolean;
    } = {},
  ): void {
    const origin = originForLog(upstreamUrl);
    if (
      outboundPathByKey.size >= SYSTEM_PROXY_CACHE_MAX_ENTRIES
      && !outboundPathByKey.has(upstreamUrl)
    ) {
      outboundPathByKey.clear();
    }
    const usable = value ? parseOutboundProxyUrl(value) : null;
    const kind: OutboundPathKind = opts.unknownReason
      ? 'unknown'
      : usable
        ? 'proxy'
        : value || opts.skippedUnsupported
          ? 'unsupported'
          : 'direct';
    outboundPathByKey.set(upstreamUrl, {
      source,
      kind,
      ...(opts.unknownReason ? { reason: opts.unknownReason } : {}),
      ...(usable && !opts.unknownReason ? { proxy: redactProxyUrlForLog(usable.url) } : {}),
      upstream: origin,
      at: Date.now(),
    });
  }

  function getOutboundPathSnapshotFor(
    upstreamCandidates: readonly string[],
  ): OutboundPathSnapshot | null {
    const wanted = new Set(upstreamCandidates.map((raw) => originForLog(raw)));
    const byOrigin = new Map<string, OutboundPathSnapshot>();
    for (const snap of outboundPathByKey.values()) {
      if (!wanted.has(snap.upstream)) continue;
      const prev = byOrigin.get(snap.upstream);
      if (!prev) {
        byOrigin.set(snap.upstream, snap);
        continue;
      }
      if (prev.kind !== snap.kind || prev.proxy !== snap.proxy) return null;
      if (snap.at > prev.at) byOrigin.set(snap.upstream, snap);
    }
    let best: OutboundPathSnapshot | null = null;
    for (const snap of byOrigin.values()) {
      if (!best || snap.at > best.at) best = snap;
    }
    return best;
  }

  async function resolveOutboundProxy(upstreamUrl: string, caller: 'cli' | 'default'): Promise<ProxyResolution> {
    if (hasProxyEnvConfig()) {
      const fromEnv = envResolver(upstreamUrl);
      logIfChanged(upstreamUrl, 'env', fromEnv);
      recordOutboundPath(upstreamUrl, 'env', fromEnv);
      return { value: fromEnv, cliDirectAllowed: fromEnv === null };
    }
    const fromSystem = await resolveViaSystemProxy(upstreamUrl, caller);
    const unresolved = caller === 'cli' && fromSystem.value === null && !fromSystem.cliDirectAllowed;
    logIfChanged(upstreamUrl, 'system', fromSystem.value, unresolved);
    recordOutboundPath(upstreamUrl, 'system', fromSystem.value, {
      unknownReason: fromSystem.unknownReason,
      skippedUnsupported: fromSystem.skippedUnsupported || unresolved,
    });
    return fromSystem;
  }

  async function resolveCliProxyRoute(upstreamUrl: string): Promise<CliProxyRoute> {
    const { value, cliDirectAllowed, cacheRevision } = await resolveOutboundProxy(upstreamUrl, 'cli');
    const proxy = parseOutboundProxyUrl(value);
    if (!proxy && !cliDirectAllowed) throw new Error('route resolution failed');
    return proxy ? { proxy, cacheRevision } : { proxy: null };
  }

  function invalidateCliProxyRoute(upstreamUrl: string, cacheRevision: number): void {
    const cached = systemProxyCache.get(upstreamUrl);
    if (cached?.cacheRevision === cacheRevision && cached.value !== null) systemProxyCache.delete(upstreamUrl);
  }

  const resolveDesktopOutboundProxy = Object.assign(
    async (upstreamUrl: string) => (await resolveOutboundProxy(upstreamUrl, 'default')).value,
    { resolveCliProxyRoute, invalidateCliProxyRoute },
  );

  function resetOutboundProxyResolverStateForTest(): void {
    resolverGeneration += 1;
    systemProxyCache.clear();
    inFlightSystemProxy.clear();
    lastLoggedByOrigin.clear();
    outboundPathByKey.clear();
  }

  return {
    resolveDesktopOutboundProxy,
    getOutboundPathSnapshotFor,
    resetOutboundProxyResolverStateForTest,
  };
}
