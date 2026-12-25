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
