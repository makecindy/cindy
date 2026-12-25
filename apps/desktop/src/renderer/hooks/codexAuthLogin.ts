import { createLogger } from '@/lib/logger';

const log = createLogger('codexAuthLogin');

export type CodexCredentialDiagnostics = {
  linkType: 'symlink' | 'hardlink' | 'file' | 'missing' | 'dangling-symlink' | 'unknown';
  healthy: boolean;
  devReadOnly: boolean;
  systemAuthMtimeMs?: number;
  systemAuthLinkCount?: number;
  orphanRepair?: 'none' | 'relinked' | 'failed';
};

export type CodexLoginResult = {
  authenticated: boolean;
  identity?: string;
  expiresAt?: number;
  errorReason?: string;
  authSource?: 'oauth' | 'api-key';
  oauthWritesBlocked?: boolean;
  credentialScope?: 'system-shared' | 'instance-isolated' | 'unknown';
  credentialDiagnostics?: CodexCredentialDiagnostics;
  recoveryRequiredReason?: string;
};

type CodexLoginStartedListener = () => void;

type PendingCodexLogin = {
  mode: 'browser' | 'device-code' | 'local';
  ownerId: string;
  promise: Promise<CodexLoginResult>;
};

export type CodexLoginLease = {
  promise: Promise<CodexLoginResult>;
  release: (options?: { cancelIfLastOwner?: boolean }) => void;
};

type CodexLoginOwnership = {
  ownerId: string;
  owners: number;
  settled: boolean;
};

let pendingCodexLogin: PendingCodexLogin | null = null;
let loginGeneration = 0;
let loginOwnerSequence = 0;
const loginOwnership = new Map<Promise<CodexLoginResult>, CodexLoginOwnership>();
const loginStartedListeners = new Set<CodexLoginStartedListener>();
const loginOwnerPrefix = (() => {
  try {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (uuid) return uuid;
    const entropy = new Uint32Array(4);
    globalThis.crypto?.getRandomValues?.(entropy);
    if (entropy.some((value) => value !== 0)) {
      return `renderer-${[...entropy].map((value) => value.toString(16)).join('-')}`;
    }
  } catch {
  }
  return `renderer-${Date.now().toString(36)}`;
})();

const cancelledLoginResult = (): CodexLoginResult => ({
  authenticated: false,
  errorReason: 'login_cancelled',
});

function nextLoginOwnerId(): string {
  loginOwnerSequence += 1;
  return `${loginOwnerPrefix}:${loginOwnerSequence}`;
}

function notifyCodexLoginStarted(): void {
  for (const listener of loginStartedListeners) {
    try {
      listener();
    } catch (error) {
      log.warn('Codex login-start listener failed', error);
    }
  }
}

export function onCodexLoginStarted(listener: CodexLoginStartedListener): () => void {
  loginStartedListeners.add(listener);
  return () => loginStartedListeners.delete(listener);
}

function invokeCodexLogin(
  mode: 'browser' | 'device-code' | 'local',
  ownerId: string,
): Promise<CodexLoginResult> {
  return window.electronAPI.maker.auth.triggerLogin(
    'codex',
    mode === 'browser' ? { ownerId } : { mode, ownerId },
  );
}

function getOrStartCodexLogin(
  mode: 'browser' | 'device-code' | 'local' = 'browser',
): PendingCodexLogin {
  if (pendingCodexLogin) {
    if (pendingCodexLogin.mode === mode) return pendingCodexLogin;

    const previous = pendingCodexLogin.promise;
    const previousOwnerId = pendingCodexLogin.ownerId;
    const generation = ++loginGeneration;
    const ownerId = nextLoginOwnerId();
    try {
      void window.electronAPI.maker.auth
        .cancelLogin('codex', { releaseOwner: true, ownerId: previousOwnerId })
        .catch(() => undefined);
    } catch {
    }
    const queued: Promise<CodexLoginResult> = previous
      .catch(() => undefined)
      .then(() => {
        if (generation !== loginGeneration) return cancelledLoginResult();
        notifyCodexLoginStarted();
        return invokeCodexLogin(mode, ownerId);
      })
      .finally(() => {
        if (pendingCodexLogin?.promise === queued) pendingCodexLogin = null;
      });
    pendingCodexLogin = { mode, ownerId, promise: queued };
    return pendingCodexLogin;
  }

  ++loginGeneration;
  notifyCodexLoginStarted();
  const ownerId = nextLoginOwnerId();
  const run: Promise<CodexLoginResult> = invokeCodexLogin(mode, ownerId).finally(() => {
    if (pendingCodexLogin?.promise === run) pendingCodexLogin = null;
  });
  pendingCodexLogin = { mode, ownerId, promise: run };
  return pendingCodexLogin;
}

export function triggerCodexLoginOnce(
  mode: 'browser' | 'device-code' | 'local' = 'browser',
): Promise<CodexLoginResult> {
  return getOrStartCodexLogin(mode).promise;
}

export function acquireCodexLogin(
  mode: 'browser' | 'device-code' | 'local' = 'browser',
): CodexLoginLease {
  const pending = getOrStartCodexLogin(mode);
  const { ownerId, promise } = pending;
  let ownership = loginOwnership.get(promise);
  if (!ownership) {
    ownership = { ownerId, owners: 0, settled: false };
    loginOwnership.set(promise, ownership);
    const markSettled = () => {
      ownership!.settled = true;
      if (ownership!.owners === 0 && loginOwnership.get(promise) === ownership) {
        loginOwnership.delete(promise);
      }
    };
    void promise.then(markSettled, markSettled);
  }
  ownership.owners += 1;

  let released = false;
  return {
    promise,
    release(options) {
      if (released) return;
      released = true;
      ownership!.owners = Math.max(0, ownership!.owners - 1);
      if (ownership!.owners !== 0) return;
      if (loginOwnership.get(promise) === ownership) loginOwnership.delete(promise);
      if (
        options?.cancelIfLastOwner !== true ||
        ownership!.settled ||
        pendingCodexLogin?.promise !== promise
      ) {
        return;
      }

      invalidatePendingCodexLogin();
      try {
        void window.electronAPI.maker.auth
          .cancelLogin('codex', { releaseOwner: true, ownerId: ownership!.ownerId })
          .catch(() => undefined);
      } catch {
      }
    },
  };
}

export function invalidatePendingCodexLogin(): void {
  ++loginGeneration;
  pendingCodexLogin = null;
}
