import { declaredPluginConsent, pluginConsentAllowance, type PluginConsentAllowance, type PluginConsentExpectation } from './pluginConsentAllowance';
import { randomUUID } from 'expo-crypto';
import type { PluginPromptDisplay } from './pluginPromptReads';
import { subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import type { PluginOperationHold, PluginSlotEntry, PluginSlotHolder } from './pluginManagementSlot';
import { PluginManagementRequestError, pluginManagementErrorCode,
  type MobileMarketInstallEntry, type PluginManagementBegin, type PluginManagementClient } from './pluginManagementClient';
import { marketItemMatchesPlugin, pluginApprovalToken, samePluginMarketSourceIdentity, type ManagedMarketDetail, type ManagedPlugin,
  type PluginManagementReceipt, type PluginManagementSnapshot, type PluginMarketSourceIdentity, type PluginUiConsentItem, type PluginUiConsentSnapshot } from './pluginManagementTypes';

export interface PluginManagementState {
  capability: 'unknown' | 'supported' | 'unsupported';
  snapshot: PluginManagementSnapshot | null;
  uiConsent?: PluginUiConsentSnapshot | null;
  receipt: PluginManagementReceipt | null;
  operationId: string | null;
  busy: boolean;
  online: boolean;
  outcome: 'idle' | 'running' | 'confirmation' | 'succeeded' | 'cancelled' | 'failed' | 'unknown';
  errorCode: string | null;
  missingReceiptFacts?: PluginManagementSnapshot | null;
  finalReadback?: 'pending' | 'read' | 'failed';
  answerHeld?: string | null;
  expectedSource?: PluginMarketSourceIdentity | null;
  expectedConsent?: PluginConsentExpectation | null;
}
export interface PluginManagementControllerOptions {
  readDisplay?: () => Promise<PluginPromptDisplay>;
  online?: boolean;
  onChange?: (state: PluginManagementState) => void;
  createOperationId?: () => string;
  pollIntervalMs?: number;
  scheduler?: { set(run: () => void, delayMs: number): unknown; clear(handle: unknown): void };
  snapshotRead?: 'installed';
}
type BeginIntent = PluginManagementBegin extends infer T ? T extends PluginManagementBegin ? Omit<T, 'operationId'> : never : never;
type ConsentIntent = { kind: 'approve-ui' | 'defer-ui'; installed: PluginUiConsentItem };
const terminal = (receipt: PluginManagementReceipt) => ['succeeded', 'cancelled', 'failed'].includes(receipt.phase);
function expectationOf(intent: BeginIntent | ConsentIntent, deviceId: string): PluginConsentExpectation | null {
  if (intent.kind === 'install') {
    const { detail } = intent;
    return { kind: intent.installed ? 'update' : 'install', deviceId, pluginId: detail.pluginId, ghostId: detail.ghostId,
      version: detail.version, releaseId: detail.releaseId, sourceType: detail.sourceType, source: detail.sourceIdentity ?? null };
  }
  if (intent.kind === 'approve-ui' && 'manifest' in intent.installed)
    return { kind: 'ui-capability', deviceId, ghostId: intent.installed.instanceKey, version: intent.installed.manifest.version };
  return null;
}
const AUTO_LOOKUP_FAILURES = 4;
const AUTO_LOOKUP_RUNNING_MAX_DELAY_MS = 5_000;
const AUTO_LOOKUP_MAX_DELAY_MS = 30_000;
const TRANSIENT_LOOKUP_ERRORS = new Set(['INVOKE_TIMEOUT', 'TIMEOUT', 'DEVICE_OFFLINE', 'NOT_CONNECTED', 'LINK_NOT_OPEN',
  'BACKPRESSURE', 'PEER_RESET', 'REMOTE_DISABLED', 'PLUGIN_MANAGEMENT_STALE']);

export function createPluginManagementController(client: PluginManagementClient, options: PluginManagementControllerOptions = {}) {
  let state: PluginManagementState = { capability: 'unknown', snapshot: null, uiConsent: null, receipt: null,
    operationId: null, busy: false, online: options.online ?? true, outcome: 'idle', errorCode: null };
  let disposed = false, epoch = 0, refreshSequence = 0, snapshotSequence = 0;
  let facts: PluginManagementSnapshot | null = null, factsSequence = 0;
  let resultReadAfter: number | null = null;
  const readsOut = new Set<number>();
  let pendingDisplay: { token: number; sequence: number; promise: Promise<PluginPromptDisplay> } | undefined;
  let timer: unknown;
  const scheduler = options.scheduler ?? { set: (run: () => void, delayMs: number) => setTimeout(run, delayMs),
    clear: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>) };
  let lookupFailures = 0, autoLookupStopped = false;
  let quietLookups = 0, quietDelay = 0, quietCap = 0;
  const resetPace = () => { quietLookups = 0; quietDelay = 0; quietCap = 0; };
  let receiver: ManagedPlugin | undefined;
  let uiConsentOperation = false;
  let opHold: PluginOperationHold | null = null;
  let opEntry: PluginSlotEntry | undefined, opWho: PluginSlotHolder | undefined;
  let opTarget: string | undefined;
  let releasedHold: PluginOperationHold | null = null;
  let answerWrittenEver = false, cancelAttempted = false;
  let shownConsent: string | null = null;
  const opGuard = () => {
    if (!opHold && releasedHold && state.operationId) takeSlotBack();
    return opHold ? opHold.guard() : !releasedHold;
  };
  const final = (outcome: PluginManagementState['outcome']) => ['succeeded', 'cancelled', 'failed'].includes(outcome);
  function waitsForCheck() {
    if (!state.operationId || final(state.outcome)) return false;
    if (state.outcome === 'unknown') return autoLookupStopped || !!missingReceipt || !!state.missingReceiptFacts;
    return state.outcome === 'confirmation' && cancelAttempted && cancelling === null;
  }
  function settleHoldIfOver() {
    if (!opHold || state.busy || writesInFlight !== 0) return;
    if (state.operationId ? final(state.outcome) : state.outcome !== 'running') settleHold();
    else if (waitsForCheck()) { const hold = opHold; settleHold(); releasedHold = hold; }
  }
  function takeSlotBack() {
    const again = releasedHold && state.operationId ? releasedHold.reacquire(state.operationId) : null;
    if (again) { opHold = again; releasedHold = null; }
  }
  const settleHold = () => { const hold = opHold; opHold = null; releasedHold = null; hold?.onSettled(); };
  let installDetail: ManagedMarketDetail | undefined;
  const listeners = new Set<() => void>();
  const current = (token: number) => !disposed && epoch === token && client.isCurrent();
  const undecided = (id: string | null) => !disposed && client.isCurrent() && !!id && state.operationId === id
    && !['succeeded', 'cancelled', 'failed'].includes(state.outcome);
  const notWritten = (error: unknown) => error instanceof PluginManagementRequestError && !error.outcomeUnknown;
  let busyHolder = 0, holderSequence = 0;
  const hold = () => (busyHolder = ++holderSequence);
  const holds = (holder: number) => holder !== 0 && busyHolder === holder;
  const release = (holder: number, patch: Partial<PluginManagementState> = {}) => {
    if (!holds(holder)) return false;
    busyHolder = 0;
    publish({ ...patch, busy: false });
    return true;
  };
  const drop = (holder: number) => { if (!release(holder)) ensureProgress(); };
  const conclude = (holder: number, patch: Partial<PluginManagementState>) => { if (!release(holder, patch)) publish(patch); };
  const answers = new Map<string, 'pending' | 'written'>();
  let cancelling: 'pending' | 'written' | null = null;
  let receiptClock = 0, shownRank = -1, appliedReceiptAt = 0;
  const consentOrder: string[] = [];
  const answerSentAt = new Map<string, number>();
  const consentIndex = (requestId: string) => {
    if (!consentOrder.includes(requestId)) consentOrder.push(requestId);
    return consentOrder.indexOf(requestId);
  };
  function rankOf(receipt: PluginManagementReceipt, issuedAt: number): number {
    if (terminal(receipt)) return Number.MAX_SAFE_INTEGER;
    if (receipt.phase === 'confirmation' && receipt.consent) return 2 * consentIndex(receipt.consent.requestId) + 1;
    let rank = 0;
    for (const [requestId, sentAt] of answerSentAt) if (sentAt < issuedAt) rank = Math.max(rank, 2 * consentIndex(requestId) + 2);
    return rank;
  }
  let requestsInFlight = 0;
  let writesInFlight = 0;
  async function tracked<T>(request: () => Promise<T>, write = false): Promise<T> {
    requestsInFlight += 1;
    if (write) writesInFlight += 1;
    try { return await request(); } finally {
      requestsInFlight -= 1;
      if (write) {
        writesInFlight -= 1;
        if (writesInFlight === 0) { settleHoldIfOver(); listeners.forEach((listener) => listener()); }
      }
    }
  }
  let lookupInFlight = false, lookupWanted = false;
  let missingReceipt: { token: number; after: number } | null = null;
  let missingFactsSequence = 0;
  const publish = (patch: Partial<PluginManagementState>) => {
    if (disposed) return;
    state = { ...state, ...patch };
    const requestId = state.receipt?.consent?.requestId;
    state.answerHeld = requestId && (answers.has(requestId) || cancelling) ? requestId : null;
    if (state.outcome !== 'confirmation' && opEntry) shownConsent = null;
    if ((patch.outcome !== undefined && patch.outcome !== 'unknown') || patch.operationId !== undefined) {
      state.missingReceiptFacts = null;
      missingReceipt = null;
    }
    settleHoldIfOver();
    if (!opHold && releasedHold && state.operationId && !final(state.outcome) && !waitsForCheck()) takeSlotBack();
    options.onChange?.(state);
    listeners.forEach((listener) => listener());
    ensureProgress();
  };
  const stopPolling = () => { if (timer !== undefined) scheduler.clear(timer); timer = undefined; };
  function ensureProgress() {
    if (disposed || !client.isCurrent()) return;
    const open = !!state.operationId && ['running', 'confirmation', 'unknown'].includes(state.outcome);
    if (!open || !state.online) { stopPolling(); return; }
    if (requestsInFlight > 0 || state.busy || lookupInFlight) return;
    if (state.outcome === 'confirmation') {
      const requestId = state.receipt?.consent?.requestId;
      if (requestId && (answers.get(requestId) === 'written' || cancelling === 'written')) publish({ outcome: 'unknown' });
      return;
    }
    if (state.outcome === 'unknown' && (missingReceipt || autoLookupStopped)) return;
    if (timer !== undefined) return;
    const interval = Math.max(250, options.pollIntervalMs ?? 1000);
    quietCap = Math.max(quietCap, state.outcome === 'running' ? AUTO_LOOKUP_RUNNING_MAX_DELAY_MS : AUTO_LOOKUP_MAX_DELAY_MS);
    quietDelay = Math.max(quietDelay, Math.min(interval * 2 ** quietLookups, quietCap));
    timer = scheduler.set(() => { timer = undefined; void reconcile(); }, quietDelay);
  }
  function matchesReceiver(live: ManagedPlugin): boolean {
    return !!receiver && live.instanceKey === receiver.instanceKey
      && live.manifest.id === receiver.manifest.id && live.namespace === receiver.namespace
      && pluginApprovalToken(live) === pluginApprovalToken(receiver);
  }
  function receiverCurrent(snapshot: PluginManagementSnapshot): boolean {
    if (receiver) return snapshot.ghosts.some(matchesReceiver);
    return !installDetail || !snapshot.ghosts.some((g) => marketItemMatchesPlugin(installDetail!, g));
  }
  let publishedSnapshotSequence = 0;
  function issueSnapshotRead(): number {
    const sequence = ++snapshotSequence;
    if (missingReceipt && state.missingReceiptFacts) publish({ missingReceiptFacts: null });
    return sequence;
  }
  function currentMissingReceiptFacts(): PluginManagementSnapshot | null {
    if (!missingReceipt || missingReceipt.token !== epoch || state.outcome !== 'unknown') return null;
    return missingFactsSequence === snapshotSequence ? state.missingReceiptFacts ?? null : null;
  }
  function publishSnapshot(sequence: number, token: number, snapshot: PluginManagementSnapshot, patch: Partial<PluginManagementState>) {
    publishedSnapshotSequence = sequence;
    const asFacts = !!missingReceipt && missingReceipt.token === token && sequence > missingReceipt.after && state.outcome === 'unknown';
    if (asFacts) missingFactsSequence = sequence;
    const settles = resultReadAfter !== null && sequence > resultReadAfter
      && (state.finalReadback === 'pending' || state.finalReadback === 'failed');
    publish({ ...patch, snapshot, ...(asFacts ? { missingReceiptFacts: snapshot } : {}),
      ...(settles ? { finalReadback: 'read' as const, errorCode: state.receipt?.errorCode ?? null } : {}) });
  }
  function readOut(sequence: number) { readsOut.add(sequence); }
  function readDone(sequence: number) {
    readsOut.delete(sequence);
    if (state.finalReadback !== 'pending' || resultReadAfter === null) return;
    for (const out of readsOut) if (out > resultReadAfter) return;
    publish({ finalReadback: 'failed' });
  }
  async function readSnapshot(token: number) {
    const sequence = issueSnapshotRead();
    const factsToken = ++factsSequence;
    readOut(sequence);
    try {
      const snapshot = await client.snapshot(options.snapshotRead);
      if (current(token) && factsToken === factsSequence) facts = snapshot;
      if (current(token) && sequence === snapshotSequence) publishSnapshot(sequence, token, snapshot, { uiConsent: null });
      return snapshot;
    } finally { readDone(sequence); }
  }
  async function acceptReceipt(receipt: PluginManagementReceipt, token: number, holder: number, issuedAt: number) {
    if (!undecided(receipt.operationId)) { drop(holder); return; }
    const rank = rankOf(receipt, issuedAt);
    if (rank < shownRank) { drop(holder); if (!disposed) publish({}); return; }
    if (rank > shownRank) resetPace();
    shownRank = rank;
    appliedReceiptAt = ++receiptClock;
    const answered = receipt.phase === 'confirmation' && !!receipt.consent
      && (answers.get(receipt.consent.requestId) === 'written' || cancelling === 'written');
    const consumed = receipt.phase === 'succeeded' && uiConsentOperation ? receiver : undefined;
    const landed = epoch;
    const displacedDisplay = consumed && pendingDisplay?.token === landed
      && pendingDisplay.sequence === snapshotSequence ? pendingDisplay.promise : undefined;
    const prompt: Partial<PluginManagementState> = {};
    if (receipt.phase === 'succeeded' && uiConsentOperation && receiver) {
      ++snapshotSequence;
      const item = state.uiConsent?.item;
      if (item?.instanceKey === receiver.instanceKey && item.approvalToken === pluginApprovalToken(receiver)) prompt.uiConsent = null;
      if (options.readDisplay && state.snapshot) prompt.snapshot = { ...state.snapshot,
        ghosts: state.snapshot.ghosts.map(ghost => matchesReceiver(ghost) ? { ...ghost, uiPromptSuppressed: true } : ghost) };
    }
    if (terminal(receipt) && !answered) resultReadAfter = snapshotSequence;
    conclude(holder, { ...prompt, receipt, outcome: answered ? 'unknown' : receipt.phase, errorCode: receipt.errorCode ?? null,
      ...(terminal(receipt) && !answered ? { finalReadback: 'pending' as const } : {}) });
    if (terminal(receipt)) {
      stopPolling();
      const readback = readSnapshot(landed), readbackSequence = snapshotSequence;
      try {
        await readback;
      } catch (error) {
        if (current(landed) && state.finalReadback !== 'read') publish({ errorCode: pluginManagementErrorCode(error) });
        if (displacedDisplay && consumed) {
          try {
            const display = await displacedDisplay;
            const item = display.uiConsent?.item;
            if (current(landed) && snapshotSequence === readbackSequence && item
              && (item.instanceKey !== consumed.instanceKey || item.approvalToken !== pluginApprovalToken(consumed))) {
              publish({ ...display });
            }
          } catch { }
        }
      }
    }
  }
  async function refresh() {
    if (disposed || !state.online || !client.isCurrent()) return;
    const token = epoch, sequence = ++refreshSequence;
    try {
      if (options.readDisplay) {
        const snapshotToken = issueSnapshotRead();
        readOut(snapshotToken);
        const reading = { token, sequence: snapshotToken, promise: options.readDisplay() };
        pendingDisplay = reading;
        try {
          const display = await reading.promise;
          if (current(token) && sequence === refreshSequence && snapshotToken === snapshotSequence) {
            publishedSnapshotSequence = snapshotToken;
            publish({ ...display, uiConsent: display.uiConsent ?? null, errorCode: null });
          }
        } finally { if (pendingDisplay === reading) pendingDisplay = undefined; readDone(snapshotToken); }
        return;
      }
      const capability = await client.capability();
      if (!current(token) || sequence !== refreshSequence) return;
      publish({ capability, uiConsent: null, errorCode: null, ...(capability === 'unsupported' ? { snapshot: null } : {}) });
      if (capability === 'supported') {
        const snapshotToken = issueSnapshotRead();
        const factsToken = ++factsSequence;
        readOut(snapshotToken);
        try {
          const snapshot = await client.snapshot(options.snapshotRead);
          if (current(token) && factsToken === factsSequence) facts = snapshot;
          if (current(token) && sequence === refreshSequence && snapshotToken === snapshotSequence)
            publishSnapshot(snapshotToken, token, snapshot, {});
        } finally { readDone(snapshotToken); }
      }
    } catch (error) {
      if (current(token) && sequence === refreshSequence) publish({ errorCode: pluginManagementErrorCode(error) });
    }
  }
  async function start(intent: BeginIntent | ConsentIntent, slotHold?: PluginOperationHold) {
    const refuse = (patch?: Partial<PluginManagementState>) => { if (patch) publish(patch); slotHold?.onSettled(); };
    if (disposed || !client.isCurrent() || (slotHold && !slotHold.guard())) { refuse(); return; }
    if (!state.online) { refuse({ errorCode: 'DEVICE_OFFLINE' }); return; }
    if (state.busy || (state.operationId && !['succeeded', 'cancelled', 'failed'].includes(state.outcome))) { refuse(); return; }
    if (state.capability !== 'supported') { refuse({ errorCode: state.capability === 'unsupported' ? 'PLUGIN_MANAGEMENT_UNSUPPORTED' : 'PLUGIN_MANAGEMENT_NOT_READY' }); return; }
    settleHold();
    opHold = slotHold ?? null;
    opEntry = slotHold?.entry; opWho = slotHold?.who;
    const token = ++epoch;
    let began = false, operationId: string | null = null;
    const holder = hold();
    answers.clear(); cancelling = null; consentOrder.length = 0; answerSentAt.clear(); shownRank = -1;
    lookupFailures = 0; autoLookupStopped = false; resetPace(); answerWrittenEver = false; cancelAttempted = false; shownConsent = null;
    resultReadAfter = null;
    publish({ busy: true, errorCode: null, operationId: null, receipt: null, outcome: 'idle', finalReadback: undefined,
      expectedSource: intent.kind === 'install' && intent.detail.sourceType !== 'server' ? intent.detail.sourceIdentity ?? null : null,
      expectedConsent: expectationOf(intent, slotHold?.who.deviceId ?? client.deviceId) });
    const installed = intent.installed;
    if (!installed && intent.kind !== 'install') { release(holder, { outcome: 'failed', errorCode: 'PLUGIN_INSTALL_CHANGED' }); return; }
    receiver = installed && 'manifest' in installed ? installed : undefined;
    uiConsentOperation = intent.kind === 'approve-ui' || intent.kind === 'defer-ui';
    installDetail = intent.kind === 'install' ? intent.detail : undefined;
    opTarget = intent.kind === 'approve-ui' ? ('manifest' in intent.installed ? pluginApprovalToken(intent.installed) : intent.installed.approvalToken) : undefined;
    try {
      let request: BeginIntent = intent as BeginIntent;
      if (intent.kind === 'install') {
        const detail = await client.detail(intent.detail.pluginId);
        if (!current(token)) { drop(holder); return; }
        if (detail.releaseId !== intent.detail.releaseId || detail.namespace !== intent.detail.namespace
          || detail.sourceType !== intent.detail.sourceType || (detail.sourceType !== 'server'
            && JSON.stringify(detail.manifest) !== JSON.stringify(intent.detail.manifest))) throw new Error('PLUGIN_RELEASE_CHANGED');
        if (detail.sourceType !== 'server') {
          if (!detail.sourceIdentity || !intent.detail.sourceIdentity) throw new Error('PLUGIN_SOURCE_UNVERIFIED');
          if (!samePluginMarketSourceIdentity(detail.sourceIdentity, intent.detail.sourceIdentity)) throw new Error('PLUGIN_SOURCE_CHANGED');
        }
        request = { ...intent, detail };
      }
      const snapshot = await readSnapshot(token);
      if (!current(token)) { drop(holder); return; }
      if (!receiver && installed && !('manifest' in installed)) {
        receiver = snapshot.ghosts.find(g => g.instanceKey === installed.instanceKey);
        if (!receiver || pluginApprovalToken(receiver) !== installed.approvalToken) throw new Error('PLUGIN_INSTALL_CHANGED');
        request = { ...intent, installed: receiver } as BeginIntent;
      }
      if (!receiverCurrent(snapshot)) throw new Error('PLUGIN_INSTALL_CHANGED');
      if ((intent.kind === 'approve-ui' || intent.kind === 'defer-ui') && !snapshot.uiCapabilityApproval)
        throw new PluginManagementRequestError('PLUGIN_UI_APPROVAL_UNSUPPORTED');
      operationId = (options.createOperationId ?? randomUUID)();
      publish({ operationId, outcome: 'running' });
      began = true;
      const issuedAt = ++receiptClock;
      const reply = await tracked(() => client.begin({ ...request, operationId: operationId!,
        ...(snapshot.uiCapabilityApproval ? { uiConsentVersion: 1 } : {}) }, () => current(token)
        && state.online && opGuard() && !!facts && receiverCurrent(facts)), true);
      await acceptReceipt(reply, token, holder, issuedAt);
    } catch (error) {
      if (began && notWritten(error) && undecided(operationId)) {
        conclude(holder, { outcome: 'failed', errorCode: pluginManagementErrorCode(error) });
        return;
      }
      if (!current(token) || (began && !undecided(operationId))) {
        drop(holder);
        if (began && !disposed) publish({});
        return;
      }
      const unknown = began && !notWritten(error);
      release(holder, { outcome: unknown ? 'unknown' : 'failed', errorCode: pluginManagementErrorCode(error) });
    }
  }
  async function reconcile() {
    if (disposed || !state.online || !client.isCurrent()) return;
    if (lookupInFlight) { lookupWanted = true; return; }
    if (state.busy) return;
    const id = state.operationId;
    if (!id || ['succeeded', 'cancelled', 'failed'].includes(state.outcome)) { await refresh(); return; }
    const token = epoch;
    stopPolling();
    missingReceipt = null;
    const holder = hold(), lookupAt = ++receiptClock;
    lookupInFlight = true;
    publish({ busy: true, missingReceiptFacts: null });
    try { await lookup(id, token, holder, lookupAt); }
    finally {
      lookupInFlight = false;
      if (lookupWanted) { lookupWanted = false; void reconcile(); } else ensureProgress();
    }
  }
  async function lookup(id: string, token: number, holder: number, lookupAt: number) {
    try {
      const reply = await tracked(() => client.operation(id));
      lookupFailures = 0; autoLookupStopped = false;
      const shownBefore = shownRank;
      if (rankOf(reply, lookupAt) <= shownBefore) quietLookups += 1;
      await acceptReceipt(reply, token, holder, lookupAt);
    } catch (error) {
      if (!current(token) || !undecided(id) || appliedReceiptAt > lookupAt) { drop(holder); return; }
      const code = pluginManagementErrorCode(error);
      const gone = code === 'NOT_FOUND';
      if (!gone) {
        lookupFailures += 1; quietLookups += 1;
        if (!TRANSIENT_LOOKUP_ERRORS.has(code) || lookupFailures >= AUTO_LOOKUP_FAILURES) autoLookupStopped = true;
        release(holder, { outcome: 'unknown', errorCode: code, missingReceiptFacts: null });
        return;
      }
      publish({ outcome: 'unknown', errorCode: code, missingReceiptFacts: null });
      const notFoundSequence = snapshotSequence;
      if (gone) missingReceipt = { token, after: notFoundSequence };
      const ours = snapshotSequence + 1;
      let fresh: PluginManagementSnapshot | null = null;
      try { fresh = await readSnapshot(token); } catch { }
      if (gone && current(token) && missingReceipt?.token === token) {
        const latestLanded = publishedSnapshotSequence === snapshotSequence && publishedSnapshotSequence > notFoundSequence;
        const facts = ours === snapshotSequence ? fresh : latestLanded ? state.snapshot : null;
        if (facts) missingFactsSequence = snapshotSequence;
        conclude(holder, { missingReceiptFacts: facts });
      }
      drop(holder);
    }
  }
  function consentAllowance(): PluginConsentAllowance | null {
    const consent = state.receipt?.consent;
    return consent ? pluginConsentAllowance(state.expectedConsent ?? null, declaredPluginConsent(consent, client.deviceId)) : null;
  }
  async function answer(confirmed: boolean) {
    const receipt = state.receipt;
    if (!receipt?.consent || state.outcome !== 'confirmation' || !state.online || state.busy || disposed || !client.isCurrent() || !opGuard()) return;
    const requestId = receipt.consent.requestId;
    if (answers.has(requestId)) return;
    const token = epoch, holder = hold();
    let sentAt = Number.POSITIVE_INFINITY;
    answers.set(requestId, 'pending');
    publish({ busy: true, errorCode: null });
    const unsent = (patch: Partial<PluginManagementState> = {}) => {
      if (answers.get(requestId) === 'pending') { answers.delete(requestId); answerSentAt.delete(requestId); }
      conclude(holder, patch);
    };
    try {
      const allowance = confirmed ? consentAllowance() : null;
      if (allowance && !allowance.allow) {
        unsent({ errorCode: allowance.reason === 'source-unverified' ? 'PLUGIN_SOURCE_UNVERIFIED'
          : allowance.reason === 'source-changed' ? 'PLUGIN_SOURCE_CHANGED' : 'PLUGIN_CONSENT_CHANGED' });
        return;
      }
      if (confirmed) {
        const snapshot = await readSnapshot(token);
        if (!current(token)) { unsent(); return; }
        if (!receiverCurrent(snapshot)) throw new PluginManagementRequestError('PLUGIN_INSTALL_CHANGED');
      }
      if (!current(token)) { unsent(); return; }
      sentAt = ++receiptClock;
      answerSentAt.set(requestId, sentAt);
      const reply = await tracked(() => client.answer(receipt.operationId, requestId, confirmed,
        () => current(token) && state.online && opGuard() && (!confirmed || (!!facts && receiverCurrent(facts))),
        receipt.consent?.runningEngineTurnCount !== undefined), true);
      answers.set(requestId, 'written'); answerWrittenEver = true;
      await acceptReceipt(reply, token, holder, ++receiptClock);
    } catch (error) {
      if (notWritten(error)) {
        unsent(current(token) && undecided(receipt.operationId) ? { errorCode: pluginManagementErrorCode(error) } : {});
        return;
      }
      answers.set(requestId, 'written'); answerWrittenEver = true;
      const sameConsent = state.outcome === 'confirmation' && state.receipt?.consent?.requestId === requestId;
      if (undecided(receipt.operationId) && (sameConsent || appliedReceiptAt < sentAt)) conclude(holder, { outcome: 'unknown', errorCode: pluginManagementErrorCode(error) });
      else conclude(holder, {});
    }
  }
  function mayCancel() {
    return !!state.operationId && state.outcome === 'confirmation' && !cancelAttempted && !answerWrittenEver
      && !!shownConsent && state.receipt?.consent?.requestId === shownConsent
      && ![...answers.values()].includes('pending') && !state.busy;
  }
  async function cancel() {
    const id = state.operationId;
    if (!id || !state.online || disposed || !client.isCurrent() || !opGuard() || !mayCancel()) return;
    cancelAttempted = true;
    const token = ++epoch, holder = hold();
    stopPolling();
    cancelling = 'pending';
    publish({ busy: true, errorCode: null });
    const sentAt = ++receiptClock;
    try {
      const reply = await tracked(() => client.cancel(id, () => current(token) && state.online && opGuard()), true);
      cancelling = 'written';
      await acceptReceipt(reply, token, holder, sentAt);
    } catch (error) {
      if (notWritten(error)) {
        if (cancelling === 'pending') cancelling = null;
        if (!release(holder, current(token) && undecided(id) ? { errorCode: pluginManagementErrorCode(error) } : {})) publish({});
        return;
      }
      cancelling = 'written';
      if (undecided(id) && appliedReceiptAt < sentAt) conclude(holder, { outcome: 'unknown', errorCode: pluginManagementErrorCode(error) });
      else conclude(holder, {});
    }
  }
  const unsubscribeOwner = subscribeMobileAuthOwner(() => {
    if (client.isCurrent()) return;
    ++epoch; stopPolling(); busyHolder = 0; answers.clear(); cancelling = null; consentOrder.length = 0; answerSentAt.clear(); shownRank = -1;
    resultReadAfter = null;
    publish({ capability: 'unknown', snapshot: null, uiConsent: null, receipt: null, operationId: null, busy: false, outcome: 'idle', errorCode: null,
      finalReadback: undefined,
    });
  });
  return {
    getState: () => state,
    currentMissingReceiptFacts,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    refresh,
    install: (detail: ManagedMarketDetail, installed?: ManagedPlugin, slotHold?: PluginOperationHold, installSource?: MobileMarketInstallEntry) =>
      start({ kind: 'install', detail, installed, installSource }, slotHold),
    uninstall: (installed: ManagedPlugin, slotHold?: PluginOperationHold) => start({ kind: 'uninstall', installed }, slotHold),
    setEnabled: (installed: ManagedPlugin, enabled: boolean) => start({ kind: enabled ? 'enable' : 'disable', installed }),
    approveUi: (installed: ManagedPlugin, slotHold?: PluginOperationHold) => start({ kind: 'approve-ui', installed }, slotHold),
    deferUi: (installed: ManagedPlugin) => start({ kind: 'defer-ui', installed }),
    approveUiFromConsent: (installed: PluginUiConsentItem) => start({ kind: 'approve-ui', installed }),
    deferUiFromConsent: (installed: PluginUiConsentItem) => start({ kind: 'defer-ui', installed }),
    answer, cancel, reconcile, mayCancel,
    canCancelNow: () => mayCancel() && opGuard(),
    markConsentShown(requestId: string) {
      if (!disposed && state.outcome === 'confirmation' && state.receipt?.consent?.requestId === requestId) shownConsent = requestId;
    },
    consentOffScreen() {
      if (disposed || !shownConsent || !opEntry) return;
      shownConsent = null;
      publish({});
    },
    consentUnseen: () => state.outcome === 'confirmation' && !!state.receipt?.consent && state.receipt.consent.requestId !== shownConsent
      && !state.answerHeld,
    ensureHold(): boolean {
      if (!opHold && releasedHold && state.operationId) takeSlotBack();
      return opHold ? opHold.guard() : !releasedHold;
    },
    cancelPhase: (): 'none' | 'inflight' | 'over' => !cancelAttempted ? 'none' : cancelling === 'pending' ? 'inflight' : 'over',
    idle: () => !state.busy && writesInFlight === 0,
    hasOpenOperation: () => !disposed && (state.busy || (!!state.operationId && !['succeeded', 'cancelled', 'failed'].includes(state.outcome))),
    lookupsStopped: () => autoLookupStopped || !!missingReceipt || !!state.missingReceiptFacts,
    pendingCheck(): { operationId: string; entry: PluginSlotEntry; who: PluginSlotHolder; detail?: ManagedMarketDetail; target?: string; waiting: boolean } | null {
      if (disposed || !opEntry || !opWho || !state.operationId || final(state.outcome)) return null;
      return { operationId: state.operationId, entry: opEntry, who: opWho, detail: installDetail, ...(opTarget ? { target: opTarget } : {}),
        waiting: !state.busy && writesInFlight === 0 && waitsForCheck() };
    },
    consentAllowance,
    finishedOperation(): { operationId: string; entry: PluginSlotEntry; who: PluginSlotHolder; detail?: ManagedMarketDetail; target?: string } | null {
      if (disposed || !opEntry || !opWho || !state.operationId || !final(state.outcome)) return null;
      return { operationId: state.operationId, entry: opEntry, who: opWho, detail: installDetail, ...(opTarget ? { target: opTarget } : {}) };
    },
    untrack(): boolean {
      if (disposed || writesInFlight > 0) return false;
      ++epoch; stopPolling(); busyHolder = 0; answers.clear(); cancelling = null;
      resultReadAfter = null;
      publish({ operationId: null, receipt: null, outcome: 'idle', busy: false, errorCode: null, finalReadback: undefined });
      settleHold();
      return true;
    },
    setOnline(online: boolean) {
      if (disposed || state.online === online) return;
      ++epoch; stopPolling(); busyHolder = 0;
      if (online) { lookupFailures = 0; autoLookupStopped = false; resetPace(); }
      const active = state.operationId && !['succeeded', 'cancelled', 'failed'].includes(state.outcome);
      publish({ online, busy: false, ...(active ? { outcome: 'unknown' as const } : {}),
        ...(!online && state.finalReadback === 'pending' ? { finalReadback: 'failed' as const } : {}) });
      if (online) void reconcile();
    },
    dispose() {
      if (disposed) return;
      releasedHold = null;
      disposed = true; ++epoch; stopPolling(); unsubscribeOwner(); listeners.clear();
      settleHold();
    },
  };
}
export type PluginManagementController = ReturnType<typeof createPluginManagementController>;

export type DetachedStep = "wait" | "cancel" | "letGo" | "keep";
export function nextDetachedStep(controller: PluginManagementController): DetachedStep {
  const state = controller.getState();
  if (!controller.hasOpenOperation()) return "letGo";
  if (!controller.idle()) return "wait";
  if (state.outcome === "confirmation" && !state.answerHeld && state.online && controller.canCancelNow()) return "cancel";
  if (controller.pendingCheck()) return "keep";
  if (state.outcome === "confirmation" && !state.answerHeld) return "letGo";
  if (state.outcome === "unknown" && (controller.lookupsStopped() || !state.online)) return "letGo";
  return "keep";
}
