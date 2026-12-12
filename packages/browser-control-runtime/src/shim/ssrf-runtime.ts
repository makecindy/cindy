import { fetch as undiciFetch, type Dispatcher } from 'undici';

import {
  closeDispatcher,
  createPinnedDispatcher,
  resolvePinnedHostnameWithPolicy,
  type LookupFn,
  type PinnedHostname,
  type SsrFPolicy,
} from '../_generated/leaf/src/infra/net/ssrf.js';

export { SsrFBlockedError } from '../_generated/leaf/src/infra/net/ssrf.js';
export type { LookupFn, SsrFPolicy } from '../_generated/leaf/src/infra/net/ssrf.js';

export interface GuardedFetchOptions {
  url: string;
  init?: RequestInit;
  signal?: AbortSignal;
  policy?: SsrFPolicy;
  timeoutMs?: number;
  requireHttps?: boolean;
  maxRedirects?: number;
  lookupFn?: LookupFn;
  dispatcherFactory?: (params: {
    url: URL;
    pinned: PinnedHostname;
    policy?: SsrFPolicy;
  }) => Dispatcher | undefined | Promise<Dispatcher | undefined>;
  beforeDispatch?: () => void | Promise<void>;
  dispatchGate?: () => void;
  auditContext?: string;
  [extra: string]: unknown;
}

export interface GuardedFetchResult {
  response: Response;
  finalUrl: string;
  release: () => Promise<void>;
}

const SENSITIVE_HEADERS = ['authorization', 'cookie', 'proxy-authorization', 'x-openclaw-password'];

export function isSameRedirectOrigin(from: URL, to: URL): boolean {
  return from.origin === to.origin;
}

function assertScheme(url: URL, requireHttps: boolean | undefined): void {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Blocked non-http(s) URL: ${url.protocol}`);
  }
  if (requireHttps && url.protocol !== 'https:') {
    throw new Error(`Blocked non-https URL: ${url.href}`);
  }
}

function awaitWithSignal<T>(
  pending: Promise<T>,
  signal: AbortSignal | undefined,
  disposeLate?: (value: T) => void,
): Promise<T> {
  if (!signal) return pending;
  return new Promise<T>((resolve, reject) => {
    let cancelled = false;
    const abort = (): void => {
      cancelled = true;
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        if (cancelled) disposeLate?.(value);
        else resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}

function passDispatchGate(params: GuardedFetchOptions, signal: AbortSignal | undefined): void {
  if (!params.dispatchGate) return;
  signal?.throwIfAborted();
  params.dispatchGate();
}

function guardSignal(params: GuardedFetchOptions): AbortSignal | undefined {
  const signal = params.signal ?? params.init?.signal ?? undefined;
  if (params.timeoutMs === undefined) return signal;
  const deadline = AbortSignal.timeout(params.timeoutMs);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

async function guardHop(
  rawUrl: string,
  policy: SsrFPolicy | undefined,
  lookupFn: LookupFn | undefined,
  requireHttps: boolean | undefined,
  dispatcherFactory: GuardedFetchOptions['dispatcherFactory'],
  signal?: AbortSignal,
): Promise<{ url: URL; dispatcher: Dispatcher }> {
  signal?.throwIfAborted();
  const url = new URL(rawUrl);
  assertScheme(url, requireHttps);
  const pinned = await awaitWithSignal(
    resolvePinnedHostnameWithPolicy(url.hostname, { policy, lookupFn }), signal,
  );
  signal?.throwIfAborted();
  const customDispatcher = await awaitWithSignal(
    Promise.resolve(dispatcherFactory?.({ url, pinned, policy })), signal,
    (late) => { void closeDispatcher(late); },
  );
  if (signal?.aborted) {
    await closeDispatcher(customDispatcher);
    signal.throwIfAborted();
  }
  const dispatcher = customDispatcher ?? createPinnedDispatcher(pinned, undefined, policy);
  return { url, dispatcher };
}

export async function fetchSingleHopWithSsrFGuard(
  params: GuardedFetchOptions,
): Promise<{ response: Response; release: () => Promise<void> }> {
  const signal = guardSignal(params);
  const { url, dispatcher } = await guardHop(
    params.url,
    params.policy,
    params.lookupFn,
    params.requireHttps,
    params.dispatcherFactory,
    signal,
  );
  try {
    await awaitWithSignal(Promise.resolve().then(() => {
      signal?.throwIfAborted();
      return params.beforeDispatch?.();
    }), signal);
    const fetchOptions = {
      ...params.init,
      signal,
      redirect: 'manual' as const,
      dispatcher,
    };
    passDispatchGate(params, signal);
    const response = (await undiciFetch(
      url.href,
      fetchOptions as unknown as Parameters<typeof undiciFetch>[1],
    )) as unknown as Response;
    return {
      response,
      release: () => closeDispatcher(dispatcher),
    };
  } catch (err) {
    await closeDispatcher(dispatcher);
    throw err;
  }
}

function stripSensitiveHeaders(init: RequestInit | undefined): RequestInit | undefined {
  if (!init?.headers) return init;
  const headers = new Headers(init.headers);
  for (const h of SENSITIVE_HEADERS) headers.delete(h);
  return { ...init, headers };
}

export async function fetchWithSsrFGuard(params: GuardedFetchOptions): Promise<GuardedFetchResult> {
  const signal = guardSignal(params);
  const maxRedirects = params.maxRedirects ?? 10;
  let currentUrl = params.url;
  let currentInit: RequestInit | undefined = params.init;
  const originUrl = new URL(params.url);

  const dispatchers: Dispatcher[] = [];
  const release = async () => {
    for (const d of dispatchers.splice(0)) await closeDispatcher(d);
  };

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const { url, dispatcher } = await guardHop(
        currentUrl,
        params.policy,
        params.lookupFn,
        params.requireHttps,
        params.dispatcherFactory,
        signal,
      );
      dispatchers.push(dispatcher);

      await awaitWithSignal(Promise.resolve().then(() => {
        signal?.throwIfAborted();
        return params.beforeDispatch?.();
      }), signal);

      const fetchOptions = {
        ...currentInit,
        signal,
        redirect: 'manual' as const,
        dispatcher,
      };
      passDispatchGate(params, signal);
      const response = (await undiciFetch(
        url.href,
        fetchOptions as unknown as Parameters<typeof undiciFetch>[1],
      )) as unknown as Response;

      const isRedirect = response.status >= 300 && response.status < 400 && response.headers.has('location');
      if (!isRedirect) {
        return { response, finalUrl: url.href, release };
      }

      const location = response.headers.get('location') as string;
      const nextUrl = new URL(location, url.href);
      currentInit =
        isSameRedirectOrigin(originUrl, nextUrl) ? currentInit : stripSensitiveHeaders(currentInit);
      currentUrl = nextUrl.href;
      await response.body?.cancel().catch(() => undefined);
    }
    throw new Error(`Too many redirects (>${maxRedirects})`);
  } catch (err) {
    await release();
    throw err;
  }
}
