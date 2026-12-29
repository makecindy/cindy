import { clearManagedRequestDeltaGateway } from '@cindy/anthropic-compat-proxy';
import { isProviderDisabled } from '@cindy/model-providers';
import type { AuthRegion } from '@cindy/auth-client';
import { createCredentialsSync, type CredentialsPayload, type CredentialsRotationScope } from '../../../desktop/src/main/model-access/credentialsSync.js';
import { getModelAccessCredentialsStore } from '../../../desktop/src/main/model-access/credentialsStore.js';
import { createGatewayKeyRejectionReporter, keyFingerprint } from '../../../desktop/src/main/model-access/gatewayKeyRejectionCore.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../../../desktop/src/main/appSessionState.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { bindRequestDeltaCredentialScope, createRequestDeltaStatus } from '../../../desktop/src/main/model-access/requestDeltaStatusCore.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import type { ModelAccessStatus } from '../../../desktop/src/shared/modelAccess.js';
import { heldCredentialMessage } from './held-credentials.js';
import type { BuiltinApiKeyWriter } from './provider-config.js';
import { holdError } from './profile-hold.js';

export function createHostModelAccess(options: {
  ownerId: string; region: AuthRegion;
  cloudAuthenticated?: boolean;
  readKey(): string | null; writeKey(value: string, assertCommit?: () => void): boolean;
  request(path: string, method: 'GET' | 'POST', signal?: AbortSignal): Promise<CredentialsPayload>;
  requestDelta?: {
    baseUrl(): string | undefined;
    hasReadyByokCredentials?(): boolean;
    query(baseUrl: string, signal: AbortSignal): Promise<unknown>;
  };
  publish(status: ModelAccessStatus): void;
  onKeyChanged(): void;
  isProfileHeld(): boolean;
  profileHoldGeneration(): number;
}) {
  const owner = activeOwnerScopeKey();
  const cloudAuthenticated = options.cloudAuthenticated ?? true;
  const log = createLogger('host-model-access');
  const metadata = getModelAccessCredentialsStore();
  let closed = false;
  const replaced = new Set<string>();
  const current = () => !closed && owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending();
  const check = () => { if (!current()) throw new Error('MODEL_ACCESS_OWNER_CHANGED'); };
  const enabled = () => cloudAuthenticated && current() && !isProviderDisabled(readModelDisableOverrides(), 'xd');
  const deltaStatus = createRequestDeltaStatus({ maxTimerMs: 30_000 });
  let requestDeltaPlatformReady = false;
  const requestDelta = options.requestDelta;
  const deltaCredentials = requestDelta && bindRequestDeltaCredentialScope(
    deltaStatus,
    () => {
      if (!cloudAuthenticated || !current()) return;
      const platformEndpoint = requestDeltaPlatformReady && enabled()
        ? metadata.getServerEndpoint() ?? undefined : undefined;
      if (!platformEndpoint && !requestDelta.hasReadyByokCredentials?.()) return;
      const baseUrl = requestDelta.baseUrl();
      return baseUrl ? { key: JSON.stringify([owner, baseUrl]), baseUrl, platformEndpoint } : undefined;
    },
    (baseUrl, signal) => requestDelta.query(baseUrl, signal),
  );
  const resetDeltaCredentials = () => { requestDeltaPlatformReady = false; deltaCredentials?.reset(); };
  const stopDeltaSession = requestDelta ? onAppSessionInvalidated(resetDeltaCredentials) : undefined;
  const held = () => options.isProfileHeld();

  function noteRequestDeltaCredentials(status: ModelAccessStatus): void {
    if (status.source !== 'server' || status.state === 'disabled' || status.state === 'unsupported' || status.state === 'idle') {
      requestDeltaPlatformReady = false;
    } else if (status.state === 'ok') {
      requestDeltaPlatformReady = true;
    }
    deltaCredentials?.refresh();
  }
  let pendingSync: 'silent' | 'normal' | null = null;
  const heldRefusal = () => holdError(heldCredentialMessage('the Cindy AI Key is not synchronized'));
  const resume = () => {
    if (!pendingSync || held() || !current()) return;
    const mode = pendingSync;
    pendingSync = null;
    void sync.resumeDeferredSync(mode === 'silent').catch(() => undefined);
  };
  const defer = (silent: boolean) => {
    if (!current()) return;
    if (!silent || pendingSync === null) pendingSync = silent ? 'silent' : 'normal';
    if (!held()) queueMicrotask(resume);
  };
  const request = async (path: string, method: 'GET' | 'POST', signal?: AbortSignal) => {
    check(); const payload = await (signal ? options.request(path, method, signal) : options.request(path, method)); check(); return payload;
  };
  const store: typeof metadata = {
    getSource: () => metadata.getSource(),
    getServerEndpoint: () => metadata.getServerEndpoint(),
    setServerCredentials: endpoint => { check(); metadata.setServerCredentials(endpoint); },
    setManualSource: () => { if (held()) throw heldRefusal(); metadata.setManualSource(); },
    clear: () => { if (held()) throw heldRefusal(); metadata.clear(); },
  };
  function write(value: string, persist: typeof options.writeKey, assertCommit?: () => void) {
    check();
    const previous = options.readKey();
    assertCommit?.();
    if (!persist(value, assertCommit)) return false;
    const endpoint = metadata.getServerEndpoint();
    if (previous && previous !== value && endpoint) clearManagedRequestDeltaGateway(endpoint, previous);
    if (previous && previous !== value) replaced.add(keyFingerprint(previous));
    try { options.onKeyChanged(); }
    catch { log.warn('Codex refresh could not be scheduled after saving its new gateway key'); }
    return true;
  }
  const sync = createCredentialsSync({
    isProviderEnabled: enabled,
    captureOperationFence: () => {
      const generation = options.profileHoldGeneration();
      return {
        isCurrent: () => !held() && options.profileHoldGeneration() === generation,
        refusal: heldRefusal,
      };
    },
    onSyncDeferred: defer,
    fetchCredentials: () => request('/api/model-access/credentials', 'GET'),
    rotateCredentials: signal => request('/api/model-access/credentials/rotate', 'POST', signal),
    readXdKey: () => { check(); return options.readKey(); },
    writeXdKey: (value, guard) => write(value, options.writeKey, guard),
    store,
    onStatusChange: status => {
      if (!current()) return;
      noteRequestDeltaCredentials(status);
      options.publish(status);
    },
    log,
  });
  const rejection = createGatewayKeyRejectionReporter({
    canUseCindyGateway: enabled,
    isSessionBoundaryPending: () => !current(),
    getCredentialSource: () => metadata.getSource(),
    readCurrentKey: options.readKey,
    requestSync: () => sync.resyncAfterKeyRejection(),
    log,
  });
  const gateway = {
    get requestDeltaEnabled() { return deltaStatus.isEnabled(); },
    get endpoint() { return cloudAuthenticated && current() ? metadata.getServerEndpoint()?.replace(/\/+$/, '') ?? '' : ''; },
    get credential() { return enabled() && metadata.getSource() === 'server' ? options.readKey() ?? '' : ''; },
  };
  return {
    rotateForOwner(scope: CredentialsRotationScope, writer: BuiltinApiKeyWriter) {
      return sync.rotateWithWriter(scope, (value, guard) => write(value, key => {
        const checkCommit = () => { check(); writer.assertCurrent(); guard(); };
        checkCommit();
        writer.store('xd', key, checkCommit);
        return true;
      }, guard));
    },
    gateway, sync, reportRejectedKey: rejection.reportUsedKey,
    reportCurrentKeyRejected: rejection.reportCurrentKey,
    isReplacedKey: (value: string) => current() && replaced.has(keyFingerprint(value)),
    async retry() {
      check();
      if (held()) { defer(false); throw heldRefusal(); }
      const generation = options.profileHoldGeneration();
      const crossedHold = () => held() || options.profileHoldGeneration() !== generation;
      let status: ModelAccessStatus;
      try { status = await sync.retry(); } catch (error) { if (crossedHold()) throw heldRefusal(); throw error; }
      check();
      if (crossedHold()) throw heldRefusal();
      return status;
    },
    resumeAfterProfileHold: resume,
    refreshRequestDeltaScope: () => deltaCredentials?.refresh(),
    async start() {
      check();
      if (!cloudAuthenticated) {
        sync.handleAuthChange({ isAuthenticated: false, userId: null, realm: null });
        return sync.getStatus();
      }
      sync.handleAuthChange({ isAuthenticated: true, userId: options.ownerId, realm: options.region });
      deltaCredentials?.refresh();
      const status = await sync.sync(); check(); return status;
    },
    close() {
      closed = true;
      stopDeltaSession?.();
      resetDeltaCredentials();
      sync.handleAuthChange({ isAuthenticated: false, userId: null, realm: null });
      replaced.clear();
    },
  };
}
