import type { Agent as NodeHttpAgent } from 'node:http';

import {
  Agent as UndiciAgent,
  Dispatcher,
  ProxyAgent,
  buildConnector,
  errors,
  fetch as undiciFetch,
} from 'undici';

import {
  isLoopbackHostname,
  parseOutboundProxyUrl,
  redactProxyUrlForLog,
  socks5Connect,
  Socks5HttpAgent,
  Socks5HttpsAgent,
  stripIpv6Brackets,
  TunnelingHttpsAgent,
  type OutboundProxyTarget,
} from '@cindy/anthropic-compat-proxy';
import { fetchSingleHopWithSsrFGuard } from '@cindy/browser-control-runtime/ssrf-runtime';



export interface ResolveOutboundDispatcherOptions {
  fallback?: Dispatcher;
  agentOptions?: UndiciAgent.Options;
  signal?: AbortSignal;
}

export function createOutboundTransport(
  resolveDesktopOutboundProxy: (url: string) => Promise<string | null | undefined> | string | null | undefined,
  log: { warn(message: string, fields?: Record<string, unknown>): void; debug(message: string, fields?: Record<string, unknown>): void },
) {
const CONNECT_ATTEMPT_TIMEOUT_MS = 2500;

const DISPATCHER_POOL_MAX_ENTRIES = 8;

const EVICTED_DISPATCHER_CLOSE_GRACE_MS = 60_000;

const ROUTING_POOL_MAX_ENTRIES = 64;

const WARNED_ORIGINS_MAX_ENTRIES = 256;

const PROXY_DECISION_TTL_MS = 30 * 1000;


const dispatcherPool = new Map<string, Dispatcher>();
const routingPool = new Map<string, Dispatcher>();
const warnedOrigins = new Set<string>();
const proxyDecisionCache = new Map<string, { raw: string | null; expiresAt: number }>();
let directAgent: UndiciAgent | null = null;

function getDirectAgent(): UndiciAgent {
  directAgent ??= new UndiciAgent({
    allowH2: false,
    connect: { autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_TIMEOUT_MS },
  });
  return directAgent;
}

function upstreamProtocol(url: URL): 'http:' | 'https:' {
  if (url.protocol === 'wss:' || url.protocol === 'https:') return 'https:';
  return 'http:';
}

function defaultPort(protocol: 'http:' | 'https:'): number {
  return protocol === 'https:' ? 443 : 80;
}

function parseUpstream(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function originOf(upstream: URL): string {
  return `${upstreamProtocol(upstream)}//${upstream.host}`;
}

function resolveKeyOf(upstream: URL): string {
  return `${originOf(upstream)}${upstream.pathname}`;
}

function resolveKeyFromParts(origin: string, path: string | undefined): string {
  const pathname = (path ?? '/').split('?')[0]?.split('#')[0] || '/';
  return `${origin}${pathname}`;
}

const PROXY_RESOLVE_TIMEOUT_MS = 2000;

function abortErrorOf(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('This operation was aborted', 'AbortError');
}

async function resolveRawProxy(
  resolveKey: string,
  origin: string,
  signal?: AbortSignal,
): Promise<string | null> {
  if (signal?.aborted) throw abortErrorOf(signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race<string | null>([
      Promise.resolve(resolveDesktopOutboundProxy(resolveKey)).then((v) => v ?? null),
      new Promise<string | null>((resolve) => {
        timer = setTimeout(() => {
          warnOnce(origin, 'resolution-timed-out', { upstream: origin });
          resolve(null);
        }, PROXY_RESOLVE_TIMEOUT_MS);
        timer.unref?.();
      }),
      new Promise<never>((_resolve, reject) => {
        if (!signal) return;
        onAbort = () => reject(abortErrorOf(signal));
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort && signal) signal.removeEventListener('abort', onAbort);
  }
}

async function resolveProxyTarget(
  upstream: URL,
  signal?: AbortSignal,
): Promise<OutboundProxyTarget | null> {
  if (isLoopbackHostname(upstream.hostname)) return null;
  const resolveKey = resolveKeyOf(upstream);
  const originUrl = originOf(upstream);
  let raw: string | null | undefined;
  try {
    raw = await resolveRawProxy(resolveKey, originUrl, signal);
  } catch (err) {
    if (signal?.aborted) throw err;
    log.warn('outbound proxy resolution failed — using direct connection', {
      upstream: originUrl,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
  rememberProxyDecision(resolveKey, raw ?? null);
  if (!raw) return null;
  const target = parseOutboundProxyUrl(raw);
  if (!target) {
    warnOnce(originUrl, 'unsupported-proxy-scheme', {
      upstream: originUrl,
      proxy: redactProxyUrlForLog(raw),
    });
    return null;
  }
  return target;
}

function rememberProxyDecision(resolveKey: string, raw: string | null): void {
  if (proxyDecisionCache.size >= ROUTING_POOL_MAX_ENTRIES) {
    proxyDecisionCache.clear();
  }
  proxyDecisionCache.set(resolveKey, { raw, expiresAt: Date.now() + PROXY_DECISION_TTL_MS });
}

function syncProxyDecision(resolveKey: string): { known: boolean; target: OutboundProxyTarget | null } {
  const hit = proxyDecisionCache.get(resolveKey);
  if (!hit || hit.expiresAt <= Date.now()) return { known: false, target: null };
  if (!hit.raw) return { known: true, target: null };
  return { known: true, target: parseOutboundProxyUrl(hit.raw) };
}

function warnOnce(origin: string, reason: string, fields: Record<string, unknown>): void {
  const key = `${origin}:${reason}`;
  if (warnedOrigins.has(key)) return;
  if (warnedOrigins.size >= WARNED_ORIGINS_MAX_ENTRIES) warnedOrigins.clear();
  warnedOrigins.add(key);
  log.warn(`outbound proxy ${reason} — using direct connection`, fields);
}

function dispatcherKey(
  proxy: OutboundProxyTarget,
  protocol: 'http:' | 'https:',
  agentOptions: UndiciAgent.Options | undefined,
): string {
  return JSON.stringify([
    proxy.kind,
    proxy.url,
    proxy.authHeader ?? '',
    proxy.username ?? '',
    proxy.password ?? '',
    protocol,
    agentOptions ? JSON.stringify(identifyFunctions(agentOptions)) : '',
  ]);
}

const functionKeys = new WeakMap<object, string>();
let functionKeySeq = 0;

function functionKey(fn: object): string {
  let key = functionKeys.get(fn);
  if (!key) {
    functionKeySeq += 1;
    key = `fn#${functionKeySeq}`;
    functionKeys.set(fn, key);
  }
  return key;
}

function identifyFunctions(value: unknown): unknown {
  if (typeof value === 'function') return functionKey(value as object);
  if (Array.isArray(value)) return value.map(identifyFunctions);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, identifyFunctions(v)]),
    );
  }
  return value;
}

function closeAfterGrace(dispatcher: Dispatcher): void {
  const timer = setTimeout(() => {
    void dispatcher.close().catch(() => {
    });
  }, EVICTED_DISPATCHER_CLOSE_GRACE_MS);
  timer.unref?.();
}

function poolGet(key: string, create: () => Dispatcher): Dispatcher {
  const existing = dispatcherPool.get(key);
  if (existing) return existing;
  if (dispatcherPool.size >= DISPATCHER_POOL_MAX_ENTRIES) {
    const oldest = dispatcherPool.keys().next().value;
    if (oldest !== undefined) {
      const evicted = dispatcherPool.get(oldest);
      dispatcherPool.delete(oldest);
      if (evicted) closeAfterGrace(evicted);
    }
  }
  const created = create();
  dispatcherPool.set(key, created);
  return created;
}

function routingPoolGet(key: string, create: () => Dispatcher): Dispatcher {
  const existing = routingPool.get(key);
  if (existing) return existing;
  if (routingPool.size >= ROUTING_POOL_MAX_ENTRIES) {
    const oldest = routingPool.keys().next().value;
    if (oldest !== undefined) routingPool.delete(oldest);
  }
  const created = create();
  routingPool.set(key, created);
  return created;
}

function createSocks5Connector(
  proxy: OutboundProxyTarget,
  connectOptions: Record<string, unknown>,
): buildConnector.connector {
  const tlsConnector = buildConnector(connectOptions as buildConnector.BuildOptions);
  return (options, callback) => {
    const protocol = options.protocol === 'https:' ? 'https:' : 'http:';
    const port = Number(options.port) || defaultPort(protocol);
    socks5Connect(proxy, stripIpv6Brackets(options.hostname), port)
      .then((socket) => {
        if (protocol !== 'https:') {
          callback(null, socket);
          return;
        }
        tlsConnector({ ...options, httpSocket: socket }, callback);
      })
      .catch((err: unknown) => {
        callback(err instanceof Error ? err : new Error(String(err)), null);
      });
  };
}

function resolveConnectOptions(
  agentOptions: UndiciAgent.Options | undefined,
): Record<string, unknown> | UndiciAgent.Options['connect'] {
  const callerConnect = agentOptions?.connect;
  if (typeof callerConnect === 'function') return callerConnect;
  return {
    autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_TIMEOUT_MS,
    ...(callerConnect && typeof callerConnect === 'object'
      ? (callerConnect as Record<string, unknown>)
      : {}),
  };
}

function createProxyDispatcher(
  proxy: OutboundProxyTarget,
  protocol: 'http:' | 'https:',
  agentOptions: UndiciAgent.Options | undefined,
  targetServername?: string,
): Dispatcher {
  log.debug('creating outbound proxy dispatcher', { proxy: proxy.url, protocol });
  const connect = resolveConnectOptions(agentOptions);
  if (proxy.kind === 'socks5') {
    const tlsOptions =
      typeof connect === 'function'
        ? { autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_TIMEOUT_MS, allowH2: false }
        : {
            ...((connect ?? {}) as Record<string, unknown>),
            ...(targetServername ? { servername: targetServername } : {}),
            allowH2: false,
          };
    return new UndiciAgent({
      ...agentOptions,
      allowH2: false,
      connect: createSocks5Connector(proxy, tlsOptions),
    });
  }
  return new ProxyAgent({
    ...agentOptions,
    allowH2: false,
    uri: proxy.url,
    ...(proxy.authHeader ? { token: proxy.authHeader } : {}),
    connect,
    proxyTls: { allowH2: false },
    ...(targetServername ? { requestTls: { servername: targetServername, allowH2: false } } : {}),
  });
}

function pinnedOrigin(address: string, upstream: URL): string {
  const host = address.includes(':') ? `[${address}]` : address;
  return `${upstream.protocol}//${host}${upstream.port ? `:${upstream.port}` : ''}`;
}

function withOriginalHost(
  headers: Dispatcher.DispatchOptions['headers'],
  host: string,
): Dispatcher.DispatchOptions['headers'] {
  if (Array.isArray(headers)) {
    const next = [...headers];
    for (let i = 0; i < next.length; i += 2) {
      if (String(next[i]).toLowerCase() === 'host') {
        next[i + 1] = host;
        return next;
      }
    }
    next.push('host', host);
    return next;
  }
  const next = { ...(headers ?? {}) } as Record<string, string | string[] | undefined>;
  for (const key of Object.keys(next)) {
    if (key.toLowerCase() === 'host') delete next[key];
  }
  next.host = host;
  return next;
}

function rewritePinnedProxyDispatchOptions(
  options: Dispatcher.DispatchOptions,
  upstream: URL,
  address: string,
): Dispatcher.DispatchOptions {
  return {
    ...options,
    origin: pinnedOrigin(address, upstream),
    headers: withOriginalHost(options.headers, upstream.host),
  };
}

function createPinnedProxyDispatcher(
  proxy: OutboundProxyTarget,
  upstream: URL,
  addresses: readonly string[],
  beforeRetry: () => void | Promise<void>,
  signal?: AbortSignal,
  dispatchGate?: () => void,
): Dispatcher {
  if (addresses.length === 0) throw new Error(`Unable to resolve hostname: ${upstream.hostname}`);
  const base = createProxyDispatcher(
    proxy,
    upstreamProtocol(upstream),
    undefined,
    upstream.hostname,
  );
  return new (class extends Dispatcher {
    override dispatch(
      options: Dispatcher.DispatchOptions,
      handler: Dispatcher.DispatchHandler,
    ): boolean {
      const dispatchAt = (index: number): boolean => {
        const address = addresses[index]!;
        let requestStarted = false;
        const attemptHandler: Dispatcher.DispatchHandler = {
          onRequestStart(controller, context) {
            requestStarted = true;
            handler.onRequestStart?.(controller, context);
          },
          onRequestUpgrade(controller, statusCode, headers, socket) {
            handler.onRequestUpgrade?.(controller, statusCode, headers, socket);
          },
          onResponseStart(controller, statusCode, headers, statusMessage) {
            handler.onResponseStart?.(controller, statusCode, headers, statusMessage);
          },
          onResponseData(controller, chunk) {
            handler.onResponseData?.(controller, chunk);
          },
          onResponseEnd(controller, trailers) {
            handler.onResponseEnd?.(controller, trailers);
          },
          onResponseError(controller, error) {
            if (!requestStarted && !controller?.aborted && !signal?.aborted && index + 1 < addresses.length) {
              void Promise.resolve()
                .then(beforeRetry)
                .then(
                  () => {
                    if (controller?.aborted || signal?.aborted) {
                      handler.onResponseError?.(controller, error);
                      return;
                    }
                    try {
                      dispatchGate?.();
                      dispatchAt(index + 1);
                    } catch (nextError) {
                      handler.onResponseError?.(
                        controller,
                        nextError instanceof Error ? nextError : new Error(String(nextError)),
                      );
                    }
                  },
                  (authorizationError: unknown) => {
                    handler.onResponseError?.(
                      controller,
                      authorizationError instanceof Error
                        ? authorizationError
                        : new Error(String(authorizationError)),
                    );
                  },
                );
              return;
            }
            handler.onResponseError?.(controller, error);
          },
          onResponseStarted() {
            handler.onResponseStarted?.();
          },
          onBodySent(chunk) {
            handler.onBodySent?.(chunk);
          },
          onRequestSent() {
            handler.onRequestSent?.();
          },
        };
        return base.dispatch(
          rewritePinnedProxyDispatchOptions(options, upstream, address),
          attemptHandler,
        );
      };

      return dispatchAt(0);
    }

    override async close(): Promise<void> {
      await base.close();
    }

    override async destroy(): Promise<void> {
      await base.destroy();
    }
  })();
}

async function guardedOutboundFetch(
  url: string,
  init: RequestInit,
  beforeDispatch: () => void | Promise<void>,
  approval?: {
    targetUrl: string;
    allowHttp?: boolean;
    allowPrivateNetwork?: boolean;
    allowBenchmarkFakeIp?: boolean;
  },
  dispatchGate?: () => void,
): Promise<{ response: Response; release: () => Promise<void> }> {
  const upstream = new URL(url);
  if (approval && approval.targetUrl !== upstream.href) {
    throw new Error('Download approval target mismatch');
  }
  const signal = init.signal ?? undefined;
  const proxy = await resolveProxyTarget(upstream, signal);
  return fetchSingleHopWithSsrFGuard({
    url,
    init,
    signal,
    requireHttps: !approval?.allowHttp,
    ...(approval?.allowPrivateNetwork
      ? { policy: { dangerouslyAllowPrivateNetwork: true, hostnameAllowlist: [upstream.hostname] } }
      : approval?.allowBenchmarkFakeIp
        ? { policy: {
            allowRfc2544BenchmarkRange: true,
            allowIpv6BenchmarkingRange: true,
            hostnameAllowlist: [upstream.hostname],
          } }
        : {}),
    ...(proxy
      ? {
          dispatcherFactory: ({ url: guardedUrl, pinned }) =>
            createPinnedProxyDispatcher(proxy, guardedUrl, pinned.addresses, beforeDispatch, signal, dispatchGate),
        }
      : {}),
    beforeDispatch,
    ...(dispatchGate ? { dispatchGate } : {}),
  });
}

interface OriginRoutingDispatcher extends Dispatcher {
  pickForUrlForTest(url: string): Dispatcher;
}

interface PrimaryRoute {
  resolveKey: string;
  proxy: OutboundProxyTarget;
  protocol: 'http:' | 'https:';
}

type OriginRoutingDispatcherCtor = new (
  primary: PrimaryRoute,
  agentOptions: UndiciAgent.Options | undefined,
) => OriginRoutingDispatcher;

let _routingDispatcherCtor: OriginRoutingDispatcherCtor | null = null;

function routingDispatcherCtor(): OriginRoutingDispatcherCtor {
  if (_routingDispatcherCtor) return _routingDispatcherCtor;
  _routingDispatcherCtor = class extends Dispatcher {
    constructor(
      private readonly primary: PrimaryRoute,
      private readonly agentOptions: UndiciAgent.Options | undefined,
    ) {
      super();
    }

    override dispatch(
      options: Dispatcher.DispatchOptions,
      handler: Dispatcher.DispatchHandler,
    ): boolean {
      return this.pick(options).dispatch(options, handler);
    }

    override async close(): Promise<void> {}
    override async destroy(): Promise<void> {}

    pickForUrlForTest(url: string): Dispatcher {
      const parsed = parseUpstream(url);
      return this.pick({
        origin: parsed ? originOf(parsed) : url,
        path: parsed ? `${parsed.pathname}${parsed.search}` : '/',
        method: 'GET',
      });
    }

    private pick(options: Dispatcher.DispatchOptions): Dispatcher {
      const target = this.targetUrl(options);
      if (!target) return this.forProxy(this.primary.proxy, this.primary.protocol);
      const origin = originOf(target);
      if (isLoopbackHostname(target.hostname)) return getDirectAgent();
      const key = resolveKeyFromParts(origin, options.path);
      if (key === this.primary.resolveKey) {
        return this.forProxy(this.primary.proxy, this.primary.protocol);
      }
      const decision = syncProxyDecision(key);
      if (!decision.known) {
        void resolveProxyTarget(parseUpstream(key) ?? target).catch(() => undefined);
        return this.forProxy(this.primary.proxy, this.primary.protocol);
      }
      if (!decision.target) return getDirectAgent();
      return this.forProxy(decision.target, upstreamProtocol(target));
    }

    private forProxy(proxy: OutboundProxyTarget, protocol: 'http:' | 'https:'): Dispatcher {
      const key = dispatcherKey(proxy, protocol, this.agentOptions);
      return poolGet(key, () => createProxyDispatcher(proxy, protocol, this.agentOptions));
    }

    private targetUrl(options: Dispatcher.DispatchOptions): URL | null {
      const raw = options.origin;
      if (raw instanceof URL) return raw;
      if (typeof raw === 'string') return parseUpstream(raw);
      return null;
    }
  } as unknown as OriginRoutingDispatcherCtor;
  return _routingDispatcherCtor;
}

async function resolveOutboundDispatcher(
  url: string,
  opts: ResolveOutboundDispatcherOptions = {},
): Promise<Dispatcher | undefined> {
  const upstream = parseUpstream(url);
  if (!upstream) return opts.fallback;
  const proxy = await resolveProxyTarget(upstream, opts.signal);
  if (!proxy) return opts.fallback;
  const protocol = upstreamProtocol(upstream);
  const resolveKey = resolveKeyOf(upstream);
  const key = dispatcherKey(proxy, protocol, opts.agentOptions);
  poolGet(key, () => createProxyDispatcher(proxy, protocol, opts.agentOptions));
  const Routing = routingDispatcherCtor();
  return routingPoolGet(
    `${key}|${resolveKey}`,
    () => new Routing({ resolveKey, proxy, protocol }, opts.agentOptions),
  );
}

const outboundFetch = (async (
  input: Parameters<typeof globalThis.fetch>[0],
  init?: Parameters<typeof globalThis.fetch>[1],
  beforeDispatch?: () => void,
  onProxyConnectRefused?: (status: number) => void,
) => {
  const target =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : ((input as { url?: string }).url ?? '');
  const signal = signalOf(input, init);
  const dispatcher = await resolveOutboundDispatcher(target, { signal });
  if (beforeDispatch && init?.redirect !== 'manual') init = { ...init, redirect: 'error' };
  if (!dispatcher) {
    beforeDispatch?.();
    return globalThis.fetch(input, init);
  }
  const request = await normalizeForUndici(input, init);
  if (request.init.redirect !== 'follow') {
    beforeDispatch?.();
    const requestDispatcher = onProxyConnectRefused
      ? dispatcher.compose(dispatch => (options, handler) => dispatch(options, {
        ...handler,
        onResponseError(controller, error) {
          if (!signal?.aborted && error instanceof errors.RequestAbortedError) {
            const refusal = /^Proxy response \(([1-5]\d{2})\) !== 200 when HTTP Tunneling$/.exec(error.message);
            if (refusal) onProxyConnectRefused(Number(refusal[1]));
          }
          handler.onResponseError?.call(this, controller, error);
        },
      }))
      : dispatcher;
    return undiciFetch(request.url as never, { ...request.init, dispatcher: requestDispatcher } as never);
  }
  return followRedirectsThroughProxy(request, dispatcher, signal, beforeDispatch);
}) as unknown as (
  input: Parameters<typeof globalThis.fetch>[0],
  init?: Parameters<typeof globalThis.fetch>[1],
  beforeDispatch?: () => void,
  onProxyConnectRefused?: (status: number) => void,
) => Promise<Response>;

function signalOf(
  input: Parameters<typeof globalThis.fetch>[0],
  init: Parameters<typeof globalThis.fetch>[1],
): AbortSignal | undefined {
  if (init && 'signal' in init && init.signal) return init.signal;
  if (typeof input === 'object' && input !== null && 'signal' in input) {
    return (input as { signal?: AbortSignal }).signal;
  }
  return undefined;
}

const MAX_REDIRECT_HOPS = 20;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function noteProxyAuthRequired(url: string, status: number): void {
  if (status !== 407) return;
  const upstream = parseUpstream(url);
  const origin = upstream ? originOf(upstream) : url;
  warnOnce(origin, 'requires-authentication', {
    upstream: origin,
    hint: 'system proxy demands credentials; set HTTPS_PROXY=http://user:pass@host:port',
  });
}

async function followRedirectsThroughProxy(
  request: { url: string; init: Record<string, unknown> },
  initialDispatcher: Dispatcher,
  signal: AbortSignal | undefined,
  beforeDispatch?: () => void,
  wrapDispatcher?: (dispatcher: Dispatcher) => Dispatcher,
): Promise<unknown> {
  let url = request.url;
  let method = String(request.init.method ?? 'GET');
  let body = request.init.body as Buffer | undefined;
  const headers = new Headers(request.init.headers as Array<[string, string]>);
  let dispatcher = initialDispatcher;

  for (let hop = 0; ; hop += 1) {
    beforeDispatch?.();
    const res = (await undiciFetch(url as never, {
      method,
      headers: [...headers] as Array<[string, string]>,
      ...(body ? { body } : {}),
      redirect: 'manual',
      ...(signal ? { signal } : {}),
      dispatcher: wrapDispatcher ? wrapDispatcher(dispatcher) : dispatcher,
    } as never)) as unknown as {
      status: number;
      headers: { get(name: string): string | null };
      body?: { cancel(): Promise<void> } | null;
    };
    noteProxyAuthRequired(url, res.status);
    const location = REDIRECT_STATUSES.has(res.status) ? res.headers.get('location') : null;
    if (!location) return res;
    if (hop >= MAX_REDIRECT_HOPS) {
      await res.body?.cancel().catch(() => undefined);
      throw new TypeError('outboundFetch: too many redirects');
    }
    let next: URL;
    try {
      next = new URL(location, url);
    } catch {
      return res;
    }
    const rewriteToGet =
      ((res.status === 301 || res.status === 302) && method === 'POST') ||
      (res.status === 303 && method !== 'GET' && method !== 'HEAD');
    if (rewriteToGet) {
      method = 'GET';
      body = undefined;
      headers.delete('content-type');
      headers.delete('content-length');
    }
    if (new URL(url).origin !== next.origin) {
      headers.delete('authorization');
      headers.delete('cookie');
      headers.delete('proxy-authorization');
    }
    await res.body?.cancel().catch(() => undefined);
    url = next.href;
    dispatcher = (await resolveOutboundDispatcher(url, { signal })) ?? getDirectAgent();
  }
}

async function normalizeForUndici(
  input: Parameters<typeof globalThis.fetch>[0],
  init: Parameters<typeof globalThis.fetch>[1],
): Promise<{ url: string; init: Record<string, unknown> }> {
  const request = new Request(input as RequestInfo, init as RequestInit);
  const streamBody = Boolean(request.body)
    && request.redirect !== 'follow'
    && (init as { duplex?: string } | undefined)?.duplex === 'half';
  const body = request.body
    ? streamBody ? request.body : Buffer.from(await request.arrayBuffer())
    : undefined;
  return {
    url: request.url,
    init: {
      method: request.method,
      headers: [...request.headers] as Array<[string, string]>,
      ...(body ? { body } : {}),
      ...(streamBody ? { duplex: 'half' } : {}),
      redirect: request.redirect,
      signal: request.signal,
    },
  };
}

type ObserveDispatch = (event: 'dispatch' | 'started') => void;
type ObservedFetch = (
  input: Parameters<typeof undiciFetch>[0], init?: Parameters<typeof undiciFetch>[1], observe?: ObserveDispatch,
) => ReturnType<typeof undiciFetch>;

function observeDispatcher(dispatcher: Dispatcher, observe?: ObserveDispatch, admit?: () => void): Dispatcher {
  if (!observe && !admit) return dispatcher;
  return dispatcher.compose(dispatch => (options, handler) => {
    admit?.();
    if (!observe) return dispatch(options, handler);
    observe('dispatch');
    return dispatch(options, {
      onRequestStart(controller, context) {
        observe('started');
        handler.onRequestStart?.(controller, context);
      },
      onRequestUpgrade: handler.onRequestUpgrade?.bind(handler),
      onRequestSent: handler.onRequestSent?.bind(handler),
      onBodySent: handler.onBodySent?.bind(handler),
      onResponseStarted: handler.onResponseStarted?.bind(handler),
      onResponseStart: handler.onResponseStart?.bind(handler),
      onResponseData: handler.onResponseData?.bind(handler),
      onResponseEnd: handler.onResponseEnd?.bind(handler),
      onResponseError: handler.onResponseError?.bind(handler),
    });
  });
}

const outboundUndiciFetch: ObservedFetch = async (input, init, observe) => {
  const target =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : ((input as { url?: string }).url ?? '');
  const signal = signalOf(
    input as Parameters<typeof globalThis.fetch>[0],
    init as Parameters<typeof globalThis.fetch>[1],
  );
  const dispatcher = await resolveOutboundDispatcher(target, { signal });
  if (!dispatcher) {
    return undiciFetch(input, { ...init, dispatcher: observeDispatcher(init?.dispatcher ?? getDirectAgent(), observe) });
  }
  const request = await normalizeForUndici(
    input as Parameters<typeof globalThis.fetch>[0],
    init as Parameters<typeof globalThis.fetch>[1],
  );
  if (request.init.redirect !== 'follow') {
    return undiciFetch(request.url, { ...request.init, dispatcher: observeDispatcher(dispatcher, observe) } as never);
  }
  return (await followRedirectsThroughProxy(request, dispatcher, signal, undefined,
    observe ? current => observeDispatcher(current, observe) : undefined)) as Awaited<
    ReturnType<typeof undiciFetch>
  >;
};

function admittedOutboundUndiciFetch(admit: () => void): ObservedFetch {
  return async (input, init, observe) => {
    const admitted = (dispatcher: Dispatcher) => observeDispatcher(dispatcher, observe, admit);
    const target =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : ((input as { url?: string }).url ?? '');
    const signal = signalOf(
      input as Parameters<typeof globalThis.fetch>[0],
      init as Parameters<typeof globalThis.fetch>[1],
    );
    const dispatcher = (await resolveOutboundDispatcher(target, { signal }))
      ?? (init?.dispatcher as Dispatcher | undefined)
      ?? getDirectAgent();
    const request = await normalizeForUndici(
      input as Parameters<typeof globalThis.fetch>[0],
      init as Parameters<typeof globalThis.fetch>[1],
    );
    if (request.init.redirect !== 'follow') {
      admit();
      return undiciFetch(request.url, { ...request.init, dispatcher: admitted(dispatcher) } as never);
    }
    return (await followRedirectsThroughProxy(request, dispatcher, signal, admit, admitted)) as Awaited<
      ReturnType<typeof undiciFetch>
    >;
  };
}

async function createOutboundHttpAgent(url: string): Promise<NodeHttpAgent | undefined> {
  const upstream = parseUpstream(url);
  if (!upstream) return undefined;
  const proxy = await resolveProxyTarget(upstream);
  if (!proxy) return undefined;
  const protocol = upstreamProtocol(upstream);
  if (proxy.kind === 'socks5') {
    return protocol === 'https:' ? new Socks5HttpsAgent(proxy) : new Socks5HttpAgent(proxy);
  }
  if (protocol !== 'https:') {
    warnOnce(`${protocol}//${upstream.host}`, 'plaintext-upstream-unsupported', {
      upstream: `${protocol}//${upstream.host}`,
      proxy: proxy.url,
    });
    return undefined;
  }
  return new TunnelingHttpsAgent(proxy);
}

function resetOutboundFetchStateForTest(): void {
  for (const dispatcher of dispatcherPool.values()) {
    void dispatcher.close().catch(() => {
    });
  }
  dispatcherPool.clear();
  routingPool.clear();
  proxyDecisionCache.clear();
  warnedOrigins.clear();
  if (directAgent) {
    const agent = directAgent;
    directAgent = null;
    void agent.close().catch(() => {
    });
  }
}

return { resolveConnectOptions, rewritePinnedProxyDispatchOptions, createPinnedProxyDispatcher, guardedOutboundFetch, resolveOutboundDispatcher, outboundFetch, outboundUndiciFetch, admittedOutboundUndiciFetch, createOutboundHttpAgent, resetOutboundFetchStateForTest };
}
