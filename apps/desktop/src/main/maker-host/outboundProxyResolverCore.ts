import {
  createEnvOutboundProxyResolver,
  hasProxyEnvConfig,
  noProxyMatches,
  parseOutboundProxyUrl,
  redactProxyUrlForLog,
  type OutboundProxyResolver,
} from '@cindy/anthropic-compat-proxy';

import { createMakerLogger } from './logger-adapter.js';
import { normalizeOutboundProxyBypassDomains } from './outboundProxyBypassSettingsCore.js';

const log = createMakerLogger('outbound-proxy');

const SYSTEM_PROXY_CACHE_TTL_MS = 30 * 1000;

export interface ChromiumProxyVerdict {
  url: string | null;
  skippedUnsupported: boolean;
}

export function parseChromiumProxyResult(result: string): ChromiumProxyVerdict {
  let socks5Fallback: string | null = null;
  let skippedUnsupported = false;
  for (const rawEntry of result.split(';')) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const spaceIdx = entry.indexOf(' ');
    const kind = (spaceIdx === -1 ? entry : entry.slice(0, spaceIdx)).toUpperCase();
    if (kind === 'DIRECT') break;
    const hostPort = spaceIdx === -1 ? '' : entry.slice(spaceIdx + 1).trim();
    if (!hostPort) continue;
    if (kind === 'PROXY') return { url: `http://${hostPort}`, skippedUnsupported };
    if (kind === 'SOCKS5') {
      socks5Fallback ??= `socks5://${hostPort}`;
      continue;
    }
    skippedUnsupported = true;
  }
  return { url: socks5Fallback, skippedUnsupported };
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

interface CachedResolution {
  value: string | null;
  unknownReason?: OutboundPathUnknownReason;
  skippedUnsupported?: boolean;
  expiresAt: number;
}

const SYSTEM_PROXY_CACHE_MAX_ENTRIES = 256;

export interface OutboundProxyResolverPorts {
  isAppReady(): boolean;
  getProxySession(): { resolveProxy(url: string): Promise<string> } | null | undefined;
  readBypassDomains(): string;
}

function matchesBypassDomains(rawBypassDomains: string, upstreamUrl: string): boolean {
  const normalized = normalizeOutboundProxyBypassDomains(rawBypassDomains);
  if (!normalized) return false;
  let u: URL;
  try {
    u = new URL(upstreamUrl);
  } catch {
    return false;
  }
  const defaultPort = u.protocol === 'https:' || u.protocol === 'wss:' ? 443 : 80;
  const port = u.port ? Number(u.port) : defaultPort;
  return noProxyMatches(normalized, u.hostname, port);
}

export function createOutboundProxyResolver(ports: OutboundProxyResolverPorts) {
  const systemProxyCache = new Map<string, CachedResolution>();
  const inFlightSystemProxy = new Map<string, Promise<SystemProxyResolution>>();
  const lastLoggedByOrigin = new Map<string, string>();
  let resolverGeneration = 0;

  function originForLog(upstreamUrl: string): string {
    try {
      const u = new URL(upstreamUrl);
      return `${u.protocol}//${u.host}`;
    } catch {
      return upstreamUrl;
    }
  }

  function logIfChanged(upstreamUrl: string, source: 'env' | 'system' | 'bypass', value: string | null): void {
    const origin = originForLog(upstreamUrl);
    const rendered = value === null ? 'direct' : redactProxyUrlForLog(value);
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
  }

  async function resolveProxyWithTimeout(
    ses: { resolveProxy(url: string): Promise<string> },
    upstreamUrl: string,
  ): Promise<TimedProxyResolution> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race<TimedProxyResolution>([
        ses.resolveProxy(upstreamUrl).then((result) => {
          const verdict = parseChromiumProxyResult(result);
          return {
            value: verdict.url,
            timedOut: false,
            skippedUnsupported: verdict.skippedUnsupported,
          };
        }),
        new Promise<TimedProxyResolution>((resolve) => {
          timer = setTimeout(
            () => resolve({ value: null, timedOut: true, skippedUnsupported: false }),
            SYSTEM_PROXY_RESOLVE_TIMEOUT_MS,
          );
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  interface SystemProxyResolution {
    value: string | null;
    unknownReason?: OutboundPathUnknownReason;
    skippedUnsupported?: boolean;
  }

  async function resolveViaSystemProxy(upstreamUrl: string): Promise<SystemProxyResolution> {
    const cached = systemProxyCache.get(upstreamUrl);
    if (cached && cached.expiresAt > Date.now()) {
      return {
        value: cached.value,
        unknownReason: cached.unknownReason,
        skippedUnsupported: cached.skippedUnsupported,
      };
    }
    const existingFlight = inFlightSystemProxy.get(upstreamUrl);
    if (existingFlight) return existingFlight;
    if (systemProxyCache.size >= SYSTEM_PROXY_CACHE_MAX_ENTRIES) systemProxyCache.clear();
    if (!ports.isAppReady()) return { value: null, unknownReason: 'app_not_ready' };
    const ses = ports.getProxySession();
    if (!ses || typeof ses.resolveProxy !== 'function') {
      return { value: null, unknownReason: 'session_unavailable' };
    }
    const generation = resolverGeneration;
    const flight = (async (): Promise<SystemProxyResolution> => {
      let value: string | null = null;
      let unknownReason: OutboundPathUnknownReason | undefined;
      let skippedUnsupported = false;
      try {
        const resolved = await resolveProxyWithTimeout(ses, upstreamUrl);
        value = resolved.value;
        skippedUnsupported = resolved.skippedUnsupported;
        if (resolved.timedOut) {
          unknownReason = 'resolve_timeout';
          log.warn('system proxy resolution timed out — using direct connection', {
            upstream: originForLog(upstreamUrl),
            timeoutMs: SYSTEM_PROXY_RESOLVE_TIMEOUT_MS,
          });
        }
      } catch (err) {
        unknownReason = 'resolve_failed';
        log.warn('system proxy resolution failed — using direct connection', {
          upstream: originForLog(upstreamUrl),
          err: err instanceof Error ? err.message : String(err),
        });
        value = null;
      }
      if (generation === resolverGeneration) {
        systemProxyCache.set(upstreamUrl, {
          value,
          unknownReason,
          skippedUnsupported,
          expiresAt:
            Date.now() + (unknownReason ? SYSTEM_PROXY_TIMEOUT_CACHE_TTL_MS : SYSTEM_PROXY_CACHE_TTL_MS),
        });
      }
      return { value, unknownReason, skippedUnsupported };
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

  const resolveDesktopOutboundProxy: OutboundProxyResolver = async (upstreamUrl) => {
    if (hasProxyEnvConfig()) {
      const fromEnv = envResolver(upstreamUrl);
      logIfChanged(upstreamUrl, 'env', fromEnv);
      recordOutboundPath(upstreamUrl, 'env', fromEnv);
      return fromEnv;
    }
    if (matchesBypassDomains(ports.readBypassDomains(), upstreamUrl)) {
      logIfChanged(upstreamUrl, 'bypass', null);
      recordOutboundPath(upstreamUrl, 'system', null);
      return null;
    }
    const fromSystem = await resolveViaSystemProxy(upstreamUrl);
    logIfChanged(upstreamUrl, 'system', fromSystem.value);
    recordOutboundPath(upstreamUrl, 'system', fromSystem.value, {
      unknownReason: fromSystem.unknownReason,
      skippedUnsupported: fromSystem.skippedUnsupported,
    });
    return fromSystem.value;
  };

  function invalidateOutboundProxyCache(): void {
    resolverGeneration += 1;
    systemProxyCache.clear();
    inFlightSystemProxy.clear();
    lastLoggedByOrigin.clear();
    outboundPathByKey.clear();
  }

  return {
    resolveDesktopOutboundProxy,
    getOutboundPathSnapshotFor,
    invalidateOutboundProxyCache,
    resetOutboundProxyResolverStateForTest: invalidateOutboundProxyCache,
  };
}
