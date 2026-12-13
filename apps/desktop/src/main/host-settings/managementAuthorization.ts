import { request } from 'node:http';
import { cloudManagementExecution } from './managementCalls.js';

export async function openManagementAuthorization(
  url: string,
  nativeOpen: (url: string) => Promise<void>,
): Promise<void> {
  const execution = cloudManagementExecution();
  if (!execution) return nativeOpen(url);
  execution.assertCurrent();
  const authorize = new URL(url);
  if (authorize.protocol !== 'https:' || authorize.username || authorize.password)
    throw new Error('MANAGEMENT_AUTH_URL_INVALID');
  const redirect =
    authorize.searchParams.get('redirect_uri') ?? authorize.searchParams.get('callback_url');
  if (!redirect) {
    execution.prompt({ kind: 'browser', url, expiresAt: Date.now() + 5 * 60_000 });
    return;
  }
  const callback = new URL(redirect);
  if (
    callback.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(callback.hostname) ||
    !callback.port ||
    callback.username ||
    callback.password ||
    callback.hash
  )
    throw new Error('MANAGEMENT_AUTH_CALLBACK_INVALID');
  const state = authorize.searchParams.get('state') ?? callback.searchParams.get('state');
  let used = false;
  execution.prompt({ kind: 'callback', url, expiresAt: Date.now() + 5 * 60_000 }, async (value) => {
    execution.assertCurrent();
    const incoming = new URL(value.trim());
    if (
      used ||
      incoming.origin !== callback.origin ||
      incoming.pathname !== callback.pathname ||
      incoming.username ||
      incoming.password ||
      incoming.hash ||
      (state && incoming.searchParams.get('state') !== state) ||
      (!incoming.searchParams.get('code') && !incoming.searchParams.get('error'))
    )
      throw new Error('MANAGEMENT_AUTH_CALLBACK_INVALID');
    used = true;
    let target = new URL(callback.href);
    target.search = incoming.search;
    const visited = new Set([target.href]);
    for (let redirects = 0; ; redirects++) {
      execution.assertCurrent();
      const response = await new Promise<{ status: number; location?: string }>(
        (resolve, reject) => {
          const req = request(
            target,
            { method: 'GET', signal: execution.signal, timeout: 5000, agent: false },
            (res) => {
              res.once('error', () => reject(new Error('MANAGEMENT_AUTH_CALLBACK_FAILED')));
              res.once('aborted', () => reject(new Error('MANAGEMENT_AUTH_CALLBACK_FAILED')));
              res.once('end', () =>
                resolve({ status: res.statusCode ?? 0, location: res.headers.location }),
              );
              res.resume();
            },
          );
          const deadline = setTimeout(
            () => req.destroy(new Error('MANAGEMENT_AUTH_CALLBACK_TIMEOUT')),
            5000,
          );
          deadline.unref();
          req.once('close', () => clearTimeout(deadline));
          req.on('timeout', () => req.destroy(new Error('MANAGEMENT_AUTH_CALLBACK_TIMEOUT')));
          req.on('error', () => reject(new Error('MANAGEMENT_AUTH_CALLBACK_FAILED')));
          req.end();
        },
      );
      execution.assertCurrent();
      if (response.status >= 200 && response.status < 300) return;
      if (
        ![301, 302, 303, 307, 308].includes(response.status) ||
        !response.location ||
        response.location.length > 12_288 ||
        redirects >= 3
      )
        throw new Error('MANAGEMENT_AUTH_CALLBACK_REJECTED');
      let next: URL;
      try {
        next = new URL(response.location, target);
      } catch {
        throw new Error('MANAGEMENT_AUTH_CALLBACK_REJECTED');
      }
      if (
        next.origin !== callback.origin ||
        next.username ||
        next.password ||
        next.hash ||
        next.pathname === callback.pathname ||
        visited.has(next.href)
      )
        throw new Error('MANAGEMENT_AUTH_CALLBACK_REJECTED');
      visited.add(next.href);
      target = next;
    }
  });
}

export function presentManagementDeviceCode(value: {
  verificationUrl: string;
  userCode: string;
  expiresAt: number;
}): void {
  const execution = cloudManagementExecution();
  if (!execution) return;
  execution.assertCurrent();
  execution.prompt({
    kind: 'device',
    url: value.verificationUrl,
    userCode: value.userCode,
    expiresAt: value.expiresAt,
  });
}

export function attachManagementAuthorization(cancel: () => void): void {
  cloudManagementExecution()?.onCancel(cancel);
}
export function assertManagementAuthorizationCurrent(): void {
  cloudManagementExecution()?.assertCurrent();
}
