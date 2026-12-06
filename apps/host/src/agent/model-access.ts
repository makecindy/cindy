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

/** The same credential state machine and owner metadata used by Desktop. The
 * gateway object is live: running adapters never retain a replaced API key. */
export function createHostModelAccess(options: {
  ownerId: string; region: AuthRegion;
  readKey(): string | null; writeKey(value: string): boolean;
  request(path: string, method: 'GET' | 'POST'): Promise<CredentialsPayload>;
  publish(status: ModelAccessStatus): void;
  onKeyChanged(): void;
  /** Coexistence plan A: a Cindy desktop app running on its own uses this profile. */
  isProfileHeld(): boolean;
  /** Raised each time such a hold begins (input-queue.mjs profileHoldGeneration). */
  profileHoldGeneration(): number;
}) {
  const owner = activeOwnerScopeKey();
  const log = createLogger('host-model-access');
  // The process-wide store, as the desktop's model access uses: shared readers such as
  // effectiveXdGatewayBaseUrl (the one-shot requests) then see what this sync writes.
  const metadata = getModelAccessCredentialsStore();
  let closed = false;
  const replaced = new Set<string>();
  const current = () => !closed && owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending();
  const check = () => { if (!current()) throw new Error('MODEL_ACCESS_OWNER_CHANGED'); };
  const enabled = () => current() && !isProviderDisabled(readModelDisableOverrides(), 'xd');
  // Coexistence plan A: while held, nothing here writes the Cindy AI Key or the owner's
  // model-access-credentials.json, both shared with the desktop (held-credentials.ts). No
  // synchronization starts or makes its next attempt while held; the skipped one runs once when the
  // hold ends (resumeAfterProfileHold). A round's answer is dropped if a hold began after admission,
  // even if it has already ended: the answer is not saved, and a fresh round runs.
  // Known limit: a hold that begins between the last check below and the GET reaching the network
  // still lets that one read go out; nothing it answers is saved. Checking it in the same synchronous
  // step as the dispatch needs the server API's dispatch hook (with model-access:rotate, after 4G-5a).
  const held = () => options.isProfileHeld();
  let pendingSync: 'silent' | 'normal' | null = null;
  const heldRefusal = () => holdError(heldCredentialMessage('the Cindy AI Key is not synchronized'));
  const resume = () => {
    if (!pendingSync || held() || !current()) return;
    const mode = pendingSync;
    pendingSync = null;
    const resumed = mode === 'silent' ? sync.resyncAfterKeyRejection() : sync.retry();
    void resumed.catch(() => undefined);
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
    /** An agent turn ended on a rejected Cindy AI Key without saying which key it used. */
    reportCurrentKeyRejected: rejection.reportCurrentKey,
    isReplacedKey: (value: string) => current() && replaced.has(keyFingerprint(value)),
    /** The window's retry (model-access:retry): 409 when a hold kept its answer from being saved. */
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
    /** The hold ended (main.ts onInputReleased): the synchronization it skipped runs once, for this owner only. */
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
