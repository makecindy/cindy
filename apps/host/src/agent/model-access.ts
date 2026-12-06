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
  // hold ends (resumeAfterProfileHold). A round is admitted under the hold generation in
  // `admittedGeneration`, and its answer is dropped once a hold began after that, even one already
  // over: the answer is then not saved, and a fresh round runs.
  // Known limit: a hold that begins between the last check below and the GET reaching the network
  // still lets that one read go out; nothing it answers is saved. Checking it in the same synchronous
  // step as the dispatch needs the server API's dispatch hook (with model-access:rotate, after 4G-5a).
  const held = () => options.isProfileHeld();
  let admittedGeneration = options.profileHoldGeneration();
  let resyncPending = false;
  const admitted = () => current() && !held() && options.profileHoldGeneration() === admittedGeneration;
  const heldRefusal = () => holdError(heldCredentialMessage('the Cindy AI Key is not synchronized'));
  /** Fence the round in progress (its answer is dropped) and start a fresh one for this owner. */
  const restart = () => {
    resyncPending = false;
    admittedGeneration = options.profileHoldGeneration();
    sync.handleProviderAccessChange();
  };
  const resume = () => { if (resyncPending && !held() && current()) restart(); };
  /** Throw in place of a write (or a dispatch) the round is no longer admitted to. */
  const assertAdmitted = () => {
    if (admitted()) return;
    resyncPending = true;
    // A hold that is already over: the fresh round runs now; still held: on release.
    queueMicrotask(resume);
    throw heldRefusal();
  };
  const request = async (path: string, method: 'GET' | 'POST') => {
    check(); assertAdmitted(); const payload = await options.request(path, method); check(); return payload;
  };
  const store: typeof metadata = {
    getSource: () => metadata.getSource(),
    getServerEndpoint: () => metadata.getServerEndpoint(),
    setServerCredentials: endpoint => { check(); assertAdmitted(); metadata.setServerCredentials(endpoint); },
    setManualSource: () => { if (held()) throw heldRefusal(); metadata.setManualSource(); },
    clear: () => { if (held()) throw heldRefusal(); metadata.clear(); },
  };
  const sync = createCredentialsSync({
    // Read before every round and every attempt, and again on each answer before the state machine
    // acts on it (credentialsSync canContinueSync), success or error alike. While held, or once a
    // hold began after the round was admitted (even one already over), the round stops here and its
    // answer is dropped: a 403/503 from the previous hold generation publishes no final state. The
    // skipped synchronization runs once: now when the hold is already over, otherwise on release.
    isProviderEnabled: () => {
      if (!held() && options.profileHoldGeneration() === admittedGeneration) return enabled();
      resyncPending = true;
      if (!held()) queueMicrotask(resume);
      return false;
    },
    fetchCredentials: () => request('/api/model-access/credentials', 'GET'),
    rotateCredentials: () => request('/api/model-access/credentials/rotate', 'POST'),
    readXdKey: () => { check(); return options.readKey(); },
    writeXdKey: async value => {
      // The last check and the write are one synchronous step.
      check(); assertAdmitted();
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
      if (held()) { resyncPending = true; throw heldRefusal(); }
      if (options.profileHoldGeneration() !== admittedGeneration) restart();
      const generation = admittedGeneration;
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
