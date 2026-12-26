import { GitlabApiError } from './types.js';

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
    throw new Error(`GitlabClient: invalid baseUrl: ${baseUrl}`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error(
      `GitlabClient: baseUrl must be http(s), got ${u.protocol}`,
    );
  }
  if (u.username || u.password) {
    throw new Error('GitlabClient: baseUrl must not contain credentials (userinfo)');
  }
  if (u.protocol === 'http:' && !opts.allowInsecureHttp && !isLoopbackHost(u.hostname)) {
    throw new Error(
      'GitlabClient: baseUrl must use https (http only allowed for loopback)',
    );
  }
}

export async function fetchWithSafeRedirect(
  url: string,
  init: RequestInit,
  maxRedirects = MAX_REDIRECTS,
  fetchImpl: typeof fetch = fetch,
  redirectMethod: 'preserve' | 'fetch' = 'preserve',
): Promise<Response> {
  let current = new URL(url);
  let lastStatus = 0;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await fetchImpl(current.toString(), { ...init, redirect: 'manual' });
    if (res.status < 300 || res.status >= 400) return res;
    lastStatus = res.status;
    const location = res.headers.get('location');
    if (!location) return res;
    let target: URL;
    try {
      target = new URL(location, current);
    } catch {
      throw new GitlabApiError(
        `GitLab redirect to invalid Location: ${location}`,
        res.status,
      );
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      throw new GitlabApiError(
        `GitLab refused redirect to unsupported protocol ${target.protocol} ${current.origin} → ${target.origin} ` +
          '(PRIVATE-TOKEN not replayed)',
        res.status,
      );
    }
    if (target.host !== current.host) {
      throw new GitlabApiError(
        `GitLab refused cross-host redirect ${current.origin} → ${target.origin} ` +
          '(PRIVATE-TOKEN not replayed across hosts)',
        res.status,
      );
    }
    if (current.protocol === 'https:' && target.protocol === 'http:') {
      throw new GitlabApiError(
        `GitLab refused HTTPS→HTTP downgrade redirect ${current.origin} → ${target.origin} ` +
          '(PRIVATE-TOKEN not replayed over plaintext; check the instance external_url uses https)',
        res.status,
      );
    }
    const method = init.method?.toUpperCase() ?? 'GET';
    if (
      redirectMethod === 'fetch' &&
      (((res.status === 301 || res.status === 302) && method === 'POST') ||
        (res.status === 303 && method !== 'GET' && method !== 'HEAD'))
    ) {
      const headers = new Headers(init.headers);
      for (const name of ['Content-Encoding', 'Content-Language', 'Content-Location', 'Content-Type', 'Content-Length']) {
        headers.delete(name);
      }
      init = { ...init, method: 'GET', body: undefined, headers };
    }
    current = target;
  }
  throw new GitlabApiError(
    `GitLab too many redirects (> ${maxRedirects})`,
    lastStatus,
  );
}
