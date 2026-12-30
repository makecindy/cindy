import type { IncomingMessage, Server, ServerResponse } from 'node:http';

import { renderOAuthResultPage, type OAuthResultPageInput } from './oauthResultPage';

export type AuthLoopbackResult = { code: string } | { error: string };

export interface AuthBrowserAuthorizationSlot {
  activate(cancel: () => void): () => void;
  cancelActive(): boolean;
}

export type AuthBrowserCancellationRace<T> = { cancelled: false; value: T } | { cancelled: true };

export function createAuthBrowserAuthorizationSlot(): AuthBrowserAuthorizationSlot {
  let activeCancel: (() => void) | null = null;
  return {
    activate(cancel) {
      activeCancel = cancel;
      return () => {
        if (activeCancel === cancel) activeCancel = null;
      };
    },
    cancelActive() {
      const cancel = activeCancel;
      if (!cancel) return false;
      activeCancel = null;
      cancel();
      return true;
    },
  };
}

export function raceAuthBrowserCancellation<T>(
  operation: Promise<T>,
  signal: AbortSignal,
): Promise<AuthBrowserCancellationRace<T>> {
  if (signal.aborted) return Promise.resolve({ cancelled: true });

  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ cancelled: true });
    };

    signal.addEventListener('abort', onAbort, { once: true });
    operation.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(signal.aborted ? { cancelled: true } : { cancelled: false, value });
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

export type AuthLoopbackPageInput = Omit<OAuthResultPageInput, 'variant'> & {
  variant: 'success' | 'error';
};

export function renderAuthLoopbackPage(input: AuthLoopbackPageInput): string {
  return renderOAuthResultPage({
    pageKind: 'desktop-login',
    copyKind: 'login.browserCallback',
    ...input,
  });
}

export interface AuthLoopbackDevBridge {
  onCallbackReady?(trigger: (result: AuthLoopbackResult) => void): void;
  onCallbackHtml?(html: string): void;
}

export interface AuthLoopbackDevBridgeSlot {
  register(bridge: AuthLoopbackDevBridge): boolean;
  attach(finish: (result: AuthLoopbackResult) => void, renderHtml: (result: AuthLoopbackResult) => string): void;
  notifyHtml(html: string): void;
}

export function createAuthLoopbackDevBridgeSlot(isPackaged: () => boolean): AuthLoopbackDevBridgeSlot {
  let bridge: AuthLoopbackDevBridge | null = null;
  return {
    register(next) {
      if (isPackaged()) return false;
      bridge = next;
      return true;
    },
    attach(finish, renderHtml) {
      if (isPackaged() || !bridge?.onCallbackReady) return;
      const current = bridge;
      current.onCallbackReady?.((result) => {
        const html = renderHtml(result);
        current.onCallbackHtml?.(html);
        finish(result);
      });
    },
    notifyHtml(html) {
      if (isPackaged()) return;
      bridge?.onCallbackHtml?.(html);
    },
  };
}

export function parseAuthLoopbackCallback(
  requestUrl: string | undefined,
  expectedState: string,
): AuthLoopbackResult | null {
  if (!requestUrl) return null;

  let callback: URL;
  try {
    callback = new URL(requestUrl, 'http://127.0.0.1');
  } catch {
    return null;
  }

  if (callback.pathname !== '/auth/callback') return null;
  if (callback.searchParams.get('state') !== expectedState) {
    return { error: 'STATE_MISMATCH' };
  }

  const providerError = callback.searchParams.get('error');
  if (providerError) return { error: providerError };

  const code = callback.searchParams.get('code');
  return code ? { code } : { error: 'INVALID_AUTH_CODE' };
}

export function authLoopbackResultPageUrl(
  authApiBaseUrl: string,
  result: AuthLoopbackResult,
): string {
  const page = new URL(`${authApiBaseUrl.replace(/\/+$/, '')}/desktop/login-callback`);
  if ('error' in result) {
    page.searchParams.set('status', 'error');
    if (/^[A-Za-z0-9_.-]{1,64}$/.test(result.error)) page.searchParams.set('detail', result.error);
  } else {
    page.searchParams.set('status', 'ok');
  }
  return page.href;
}

export function handleAuthLoopbackRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: { state: string; authApiBaseUrl: string },
): AuthLoopbackResult | null {
  const result = request.method === 'GET'
    ? parseAuthLoopbackCallback(request.url, options.state)
    : null;
  if (!result) {
    response.writeHead(404, { Connection: 'close' }).end();
    return null;
  }
  response.writeHead(302, {
    Location: authLoopbackResultPageUrl(options.authApiBaseUrl, result),
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    Connection: 'close',
  }).end();
  return 'error' in result && result.error === 'STATE_MISMATCH' ? null : result;
}

const LOOPBACK_CLOSE_GRACE_MS = 1_000;

export function closeAuthLoopbackServer(server: Server): void {
  if (!server.listening) return;
  server.close();
  setTimeout(() => server.closeAllConnections(), LOOPBACK_CLOSE_GRACE_MS).unref();
}
