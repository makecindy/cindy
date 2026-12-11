import { isProviderDisabled } from '@cindy/model-providers';
import type { AuthRegion } from '@cindy/auth-client';
import { createCredentialsSync, type CredentialsPayload } from '../../../desktop/src/main/model-access/credentialsSync.js';
import { getModelAccessCredentialsStore } from '../../../desktop/src/main/model-access/credentialsStore.js';
import { createGatewayKeyRejectionReporter, keyFingerprint } from '../../../desktop/src/main/model-access/gatewayKeyRejectionCore.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import type { ModelAccessStatus } from '../../../desktop/src/shared/modelAccess.js';
import { heldCredentialMessage } from './held-credentials.js';
import { holdError } from './profile-hold.js';

export function createHostModelAccess(options: {
  ownerId: string; region: AuthRegion;
  readKey(): string | null; writeKey(value: string): boolean;
  request(path: string, method: 'GET' | 'POST'): Promise<CredentialsPayload>;
  publish(status: ModelAccessStatus): void;
  onKeyChanged(): void;
  isProfileHeld(): boolean;
  profileHoldGeneration(): number;
}) {
  const owner = activeOwnerScopeKey();
  const log = createLogger('host-model-access');
  const metadata = getModelAccessCredentialsStore();
  let closed = false;
  const replaced = new Set<string>();
  const current = () => !closed && owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending();
  const check = () => { if (!current()) throw new Error('MODEL_ACCESS_OWNER_CHANGED'); };
  const enabled = () => current() && !isProviderDisabled(readModelDisableOverrides(), 'xd');
  const held = () => options.isProfileHeld();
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
  const request = async (path: string, method: 'GET' | 'POST') => {
    check(); const payload = await options.request(path, method); check(); return payload;
  };
  const store: typeof metadata = {
    getSource: () => metadata.getSource(),
    getServerEndpoint: () => metadata.getServerEndpoint(),
    setServerCredentials: endpoint => { check(); metadata.setServerCredentials(endpoint); },
    setManualSource: () => { if (held()) throw heldRefusal(); metadata.setManualSource(); },
    clear: () => { if (held()) throw heldRefusal(); metadata.clear(); },
  };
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
    rotateCredentials: () => request('/api/model-access/credentials/rotate', 'POST'),
    readXdKey: () => { check(); return options.readKey(); },
    writeXdKey: async value => {
      check();
      const previous = options.readKey();
      if (!options.writeKey(value)) return false;
      if (previous && previous !== value) replaced.add(keyFingerprint(previous));
      try { options.onKeyChanged(); }
      catch { log.warn('Codex refresh could not be scheduled after saving its new gateway key'); }
      return true;
    },
    store,
    onStatusChange: status => { if (current()) options.publish(status); },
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
    get endpoint() { return current() ? metadata.getServerEndpoint()?.replace(/\/+$/, '') ?? '' : ''; },
    get credential() { return enabled() && metadata.getSource() === 'server' ? options.readKey() ?? '' : ''; },
  };
  return {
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
    async start() {
      check(); sync.handleAuthChange({ isAuthenticated: true, userId: options.ownerId, realm: options.region });
      const status = await sync.sync(); check(); return status;
    },
    close() {
      closed = true;
      sync.handleAuthChange({ isAuthenticated: false, userId: null, realm: null });
      replaced.clear();
    },
  };
}
