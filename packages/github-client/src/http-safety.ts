import { GithubApiError } from './types.js';

const MAX_REDIRECTS = 5;

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    h === 'localhost' ||
    h === '127.0.0.1' ||
    h === '::1' ||
    h.endsWith('.localhost')
  );
}

export interface AssertSafeBaseUrlOptions {
  allowInsecureHttp?: boolean;
}

export function assertSafeBaseUrl(
  baseUrl: string,
  opts: AssertSafeBaseUrlOptions = {},
): void {
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    throw new Error(`GithubClient: invalid baseUrl: ${baseUrl}`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error(
      `GithubClient: baseUrl must be http(s), got ${u.protocol}`,
    );
  }
  if (u.username || u.password) {
    throw new Error('GithubClient: baseUrl must not contain credentials (userinfo)');
  }
  if (u.protocol === 'http:' && !opts.allowInsecureHttp && !isLoopbackHost(u.hostname)) {
    throw new Error(
      'GithubClient: baseUrl must use https (http only allowed for loopback)',
    );
  }
}

export async function fetchWithSafeRedirect(
  url: string,
  init: RequestInit,
  maxRedirects = MAX_REDIRECTS,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const { origin, host, protocol } = new URL(url);
  let current = url;
  let lastStatus = 0;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await fetchImpl(current, { ...init, redirect: 'manual' });
    if (res.status < 300 || res.status >= 400) return res;
    lastStatus = res.status;
    const location = res.headers.get('location');
    if (!location) return res;
    let target: URL;
    try {
      target = new URL(location, current);
    } catch {
      throw new GithubApiError(
        `GitHub redirect to invalid Location: ${location}`,
        res.status,
      );
    }
    const isHostChange = target.host !== host;
    const isDowngrade = target.protocol === 'http:' && protocol === 'https:';
    if (isHostChange || isDowngrade) {
      throw new GithubApiError(
        `GitHub refused cross-host redirect ${origin} → ${target.origin} ` +
          '(Authorization token not replayed across hosts)',
        res.status,
      );
    }
    current = target.toString();
  }
  throw new GithubApiError(
    `GitHub too many redirects (> ${maxRedirects})`,
    lastStatus,
  );
}
