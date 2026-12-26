import type { AuthRegion } from '@cindy/auth-client';

import type { ModelAccessStatus } from '../../shared/modelAccess.js';
import { hasAuthSessionIdentityChanged } from './authSessionIdentity.js';
import type { ModelAccessCredentialsStore } from './credentialsStore.js';

export interface CredentialsFetchError {
  code: string;
  statusCode: number;
  retryAt?: number;
}

interface TransientFailure {
  recoverable: boolean;
  retryAt: number;
}

function asFetchError(err: unknown): CredentialsFetchError {
  if (
    err &&
    typeof err === 'object' &&
    typeof (err as { code?: unknown }).code === 'string' &&
    typeof (err as { statusCode?: unknown }).statusCode === 'number'
  ) {
    return err as CredentialsFetchError;
  }
  return { code: 'UNKNOWN', statusCode: 0 };
}

export interface CredentialsPayload {
  endpoint: string;
  apiKey: string;
}

export function isValidCredentialsPayload(p: unknown): p is CredentialsPayload {
  if (typeof p !== 'object' || p === null) return false;
  const { apiKey, endpoint } = p as { apiKey?: unknown; endpoint?: unknown };
  if (typeof apiKey !== 'string' || apiKey.trim() === '') return false;
  if (typeof endpoint !== 'string' || endpoint.trim() === '') return false;
  try {
    const url = new URL(endpoint);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function isRecoverable({ code, statusCode }: CredentialsFetchError): boolean {
  return code !== 'ACCOUNT_UNAVAILABLE'
    && (statusCode < 400 || statusCode === 408 || statusCode === 429 || statusCode >= 500);
}

interface CredentialsOperationFence {
  isCurrent(): boolean;
  refusal(): Error;
}

export interface CredentialsRotationScope {
  signal: AbortSignal;
  assertBeforeCommit(): void;
}

type KeyWriter = (key: string, assertCommit?: () => void) => boolean | Promise<boolean>;

export interface CredentialsAutoRecoveryOptions {
  minIntervalMs: number;
  maxDelayMs: number;
  maxAttempts: number;
}

export interface CredentialsSyncDeps {
  isProviderEnabled?(): boolean;
  captureOperationFence?(): CredentialsOperationFence;
  onSyncDeferred?(silent: boolean): void;
  fetchCredentials(): Promise<CredentialsPayload>;
  rotateCredentials(signal?: AbortSignal): Promise<CredentialsPayload>;
  readXdKey(): string | null;
  writeXdKey: KeyWriter;
  store: ModelAccessCredentialsStore;
  onStatusChange(status: ModelAccessStatus): void;
  retryDelaysMs?: number[];
  autoRecovery?: CredentialsAutoRecoveryOptions;
  sleep?(ms: number): Promise<void>;
  log?: {
    info(msg: string): void;
    warn(msg: string): void;
  };
}

export interface CredentialsSync {
  getStatus(): ModelAccessStatus;
  sync(): Promise<ModelAccessStatus>;
  retry(): Promise<ModelAccessStatus>;
  recoverFromFailure(minIntervalMs: number): void;
  resyncAfterKeyRejection(): Promise<ModelAccessStatus>;
  resumeDeferredSync(silent: boolean): Promise<ModelAccessStatus>;
  handleProviderAccessChange(): void;
  rotate(scope?: CredentialsRotationScope): Promise<ModelAccessStatus>;
  handleAuthChange(state: {
    isAuthenticated: boolean;
    userId?: string | null;
    realm?: AuthRegion | null;
  }): void;
  noteManualKeySaved(): void;
  noteManualKeyRemoved(): void;
}

const DEFAULT_RETRY_DELAYS_MS = [2_000, 8_000];

interface SyncMode {
  silent: boolean;
}

type GuardedWriter = (key: string, assertCommit: () => void) => boolean | Promise<boolean>;

export function createCredentialsSync(deps: CredentialsSyncDeps): CredentialsSync & {
  rotateWithWriter(scope: CredentialsRotationScope, write: GuardedWriter): Promise<ModelAccessStatus>;
} {
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const retryDelays = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;

  let status: ModelAccessStatus = snapshot('idle');
  let inflight: Promise<ModelAccessStatus> | null = null;
  let inflightMode: SyncMode = { silent: false };
  let inflightFence: CredentialsOperationFence | undefined;
  let epoch = 0;
  let inflightEpoch = -1;
  let currentUserId: string | null = null;
  let currentRealm: AuthRegion | null = null;
  let recoverableFailure: { at: number; retryAt: number } | null = null;
  let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  let autoRecoveryAttempts = 0;

  const isProviderEnabled = () => deps.isProviderEnabled?.() !== false;

  function clearAutoRecoveryTimer(): void {
    if (recoveryTimer === null) return;
    clearTimeout(recoveryTimer);
    recoveryTimer = null;
  }

  function scheduleAutoRecovery(myEpoch: number): void {
    const policy = deps.autoRecovery;
    if (!policy || !recoverableFailure || myEpoch !== epoch) return;
    if (currentUserId === null || deps.store.getSource() === 'manual' || !isProviderEnabled()) return;
    if (autoRecoveryAttempts >= policy.maxAttempts) return;
    const now = Date.now();
    const delayMs = recoverableFailure.retryAt > now
      ? recoverableFailure.retryAt - now
      : policy.minIntervalMs;
    if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > policy.maxDelayMs) return;
    clearAutoRecoveryTimer();
    const timer = setTimeout(() => {
      if (recoveryTimer === timer) recoveryTimer = null;
      if (myEpoch !== epoch || !recoverableFailure || currentUserId === null) return;
      if (deps.store.getSource() === 'manual' || !isProviderEnabled()) return;
      autoRecoveryAttempts += 1;
      void startSync(false, true).catch(() => undefined);
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
    recoveryTimer = timer;
  }

  function canContinueSync(myEpoch: number, isAdmitted: () => boolean): boolean {
    if (myEpoch !== epoch || !isAdmitted()) return false;
    if (isProviderEnabled()) return true;
    if (status.state === 'syncing') setStatus('idle');
    return false;
  }

  function snapshot(
    state: ModelAccessStatus['state'],
    errorCode?: string,
  ): ModelAccessStatus {
    return {
      state,
      ...(errorCode ? { errorCode } : {}),
      source: deps.store.getSource(),
      endpoint: deps.store.getServerEndpoint(),
      accountTier: null,
    };
  }

  function setStatus(state: ModelAccessStatus['state'], errorCode?: string): ModelAccessStatus {
    status = snapshot(state, errorCode);
    recoverableFailure = null;
    clearAutoRecoveryTimer();
    if (state !== 'failed' && state !== 'syncing') autoRecoveryAttempts = 0;
    deps.onStatusChange(status);
    return status;
  }

  function setStatusIfFresh(
    myEpoch: number,
    state: ModelAccessStatus['state'],
    errorCode?: string,
  ): ModelAccessStatus {
    if (myEpoch !== epoch) return status;
    return setStatus(state, errorCode);
  }

  async function attemptOnce(
    myEpoch: number,
    mode: SyncMode,
    isAdmitted: () => boolean,
  ): Promise<ModelAccessStatus | TransientFailure | 'stale'> {
    let payload: CredentialsPayload;
    try {
      payload = await deps.fetchCredentials();
    } catch (err) {
      if (!canContinueSync(myEpoch, isAdmitted)) return 'stale';
      const e = asFetchError(err);
      if (e.statusCode === 503 || e.code === 'MODEL_ACCESS_DISABLED') {
        deps.log?.info('model-access disabled on server, falling back to manual key flow');
        return setStatusIfFresh(myEpoch, 'disabled');
      }
      if (e.statusCode === 403 || e.code === 'ORG_NOT_SUPPORTED') {
        deps.log?.info('org not supported by model-access, xd provider unavailable');
        return setStatusIfFresh(myEpoch, 'unsupported');
      }
      deps.log?.warn(`model-access credentials fetch failed: ${e.code} (${e.statusCode})`);
      const retryAt = typeof e.retryAt === 'number' && Number.isFinite(e.retryAt) ? e.retryAt : 0;
      return { recoverable: isRecoverable(e), retryAt };
    }
    if (!canContinueSync(myEpoch, isAdmitted)) return 'stale';
    if (!isValidCredentialsPayload(payload)) {
      deps.log?.warn('model-access credentials response invalid (empty key / bad endpoint), kept local');
      return { recoverable: true, retryAt: 0 };
    }
    return applyPayload(payload, myEpoch, mode, isAdmitted);
  }

  async function applyPayload(
    payload: CredentialsPayload,
    myEpoch: number,
    mode: SyncMode,
    isAdmitted: () => boolean,
    scopedWrite?: { check(): void; write: GuardedWriter },
  ): Promise<ModelAccessStatus> {
    if (myEpoch !== epoch || !isAdmitted()) return status;
    const current = deps.readXdKey();
    if (current !== payload.apiKey) {
      const written = scopedWrite ? scopedWrite.write(payload.apiKey, scopedWrite.check) : deps.writeXdKey(payload.apiKey);
      const ok = scopedWrite && typeof written === 'boolean' ? written : await written;
      if (myEpoch !== epoch || !isAdmitted()) return status;
      if (!ok) {
        if (mode.silent) {
          deps.log?.warn('model-access key write failed after key rejection, keeping current status');
          return status;
        }
        deps.log?.warn('model-access key write failed (safeStorage unavailable?)');
        return setStatus('failed', 'SAFE_STORAGE_UNAVAILABLE');
      }
    }
    deps.store.setServerCredentials(payload.endpoint);
    return setStatus('ok');
  }

  async function runSync(myEpoch: number, mode: SyncMode, isAdmitted: () => boolean): Promise<ModelAccessStatus> {
    if (myEpoch !== epoch) return status;
    if (!mode.silent) setStatus('syncing');
    for (let attempt = 0; ; attempt++) {
      if (!canContinueSync(myEpoch, isAdmitted)) return status;
      const result = await attemptOnce(myEpoch, mode, isAdmitted);
      if (result === 'stale' || myEpoch !== epoch) return status;
      if ('state' in result) return result;
      if (!isAdmitted()) return status;
      const serverWaitMs = result.retryAt - Date.now();
      if (attempt >= retryDelays.length || serverWaitMs > Math.max(...retryDelays)) {
        if (mode.silent) {
          deps.log?.warn('model-access re-sync after key rejection failed, keeping current status');
          return status;
        }
        const failed = setStatus('failed', 'SYNC_FAILED');
        if (result.recoverable) {
          recoverableFailure = { at: Date.now(), retryAt: result.retryAt };
          scheduleAutoRecovery(myEpoch);
        }
        return failed;
      }
      await sleep(Math.max(retryDelays[attempt], serverWaitMs));
      if (myEpoch !== epoch) return status;
    }
  }

  function startSync(silent = false, fromAutoRecovery = false): Promise<ModelAccessStatus> {
    if (!fromAutoRecovery && !silent) {
      clearAutoRecoveryTimer();
      autoRecoveryAttempts = 0;
    }
    const fence = deps.captureOperationFence?.();
    if (fence?.isCurrent() === false) {
      deps.onSyncDeferred?.(silent);
      return Promise.resolve(status);
    }
    if (!isProviderEnabled()) return Promise.resolve(status);
    if (inflight && inflightEpoch === epoch) {
      if (!silent) inflightMode.silent = false;
      if (inflightFence?.isCurrent() !== false) return inflight;
      silent = inflightMode.silent;
      epoch++;
    }
    const myEpoch = epoch;
    inflightEpoch = myEpoch;
    const mode: SyncMode = { silent };
    inflightMode = mode;
    inflightFence = fence;
    const isAdmitted = () => {
      if (fence?.isCurrent() !== false) return true;
      deps.onSyncDeferred?.(mode.silent);
      return false;
    };
    const run = runSync(myEpoch, mode, isAdmitted).finally(() => {
      if (inflight === run) inflight = null;
    });
    inflight = run;
    return run;
  }

  async function rotate(scope?: CredentialsRotationScope, writeXdKey: GuardedWriter = deps.writeXdKey) {
    const fence = deps.captureOperationFence?.();
    const checkRequest = () => { scope?.signal.throwIfAborted(); scope?.assertBeforeCommit(); };
    const assertAdmitted = () => {
      checkRequest();
      if (fence?.isCurrent() === false) throw fence.refusal();
    };
    assertAdmitted();
    if (inflight) await inflight.catch(() => undefined);
    assertAdmitted();
    const myEpoch = epoch;
    const admitAfterDispatch = () => {
      checkRequest();
      if (fence?.isCurrent() !== false) return true;
      if (!scope && myEpoch === epoch) deps.onSyncDeferred?.(true);
      throw fence.refusal();
    };
    let payload: CredentialsPayload;
    try {
      payload = scope ? await deps.rotateCredentials(scope.signal) : await deps.rotateCredentials();
    } catch (error) {
      admitAfterDispatch();
      throw error;
    }
    admitAfterDispatch();
    if (myEpoch !== epoch) {
      throw Object.assign(new Error('rotate outcome discarded: account changed'), {
        code: 'STALE_ACCOUNT',
        statusCode: 0,
      });
    }
    if (!isValidCredentialsPayload(payload)) {
      throw Object.assign(new Error('rotate response invalid'), {
        code: 'INVALID_RESPONSE',
        statusCode: 0,
      });
    }
    return applyPayload(payload, myEpoch, { silent: false }, admitAfterDispatch,
      scope && { check: assertAdmitted, write: writeXdKey });
  }

  return {
    getStatus() {
      return status;
    },

    sync() {
      if (status.state === 'unsupported' || status.state === 'disabled') {
        return Promise.resolve(status);
      }
      return startSync();
    },

    retry() {
      return startSync();
    },

    recoverFromFailure(minIntervalMs) {
      if (!recoverableFailure || currentUserId === null || deps.store.getSource() === 'manual') return;
      if (Date.now() < Math.max(recoverableFailure.at + minIntervalMs, recoverableFailure.retryAt)) return;
      void startSync().catch(() => undefined);
    },

    resyncAfterKeyRejection() {
      if (status.state === 'unsupported' || status.state === 'disabled') {
        return Promise.resolve(status);
      }
      return startSync(true);
    },

    resumeDeferredSync(silent) {
      return startSync(silent);
    },

    handleProviderAccessChange() {
      epoch++;
      clearAutoRecoveryTimer();
      autoRecoveryAttempts = 0;
      if (status.state === 'syncing') setStatus('idle');
      if (currentUserId !== null && isProviderEnabled()) {
        void startSync().catch(() => undefined);
      }
    },

    rotate: scope => rotate(scope),
    rotateWithWriter: rotate,

    handleAuthChange(state) {
      if (state.isAuthenticated) {
        const userId = state.userId ?? null;
        const realm = state.realm ?? null;
        if (
          hasAuthSessionIdentityChanged(
            { userId: currentUserId, realm: currentRealm },
            { userId, realm },
          )
        ) {
          epoch++;
          clearAutoRecoveryTimer();
          autoRecoveryAttempts = 0;
        }
        if (userId !== null) currentUserId = userId;
        if (realm !== null) currentRealm = realm;
        void startSync().catch(() => undefined);
      } else {
        epoch++;
        currentUserId = null;
        currentRealm = null;
        setStatus('idle');
      }
    },

    noteManualKeySaved() {
      deps.store.setManualSource();
      setStatus(status.state, status.errorCode);
    },

    noteManualKeyRemoved() {
      deps.store.clear();
      setStatus(status.state, status.errorCode);
    },
  };
}
