import {
  GHOST_PANEL_DETACH_DEADLINE_MS,
  GHOST_PANEL_DETACH_READY_CHANNEL,
  GHOST_PANEL_LIFECYCLE_CHANNEL,
  parseGhostPanelDetachReadyMessage,
  type GhostPanelDetachReason,
  type GhostPanelLifecycleMessage,
} from '@cindy/plugin-protocol';

import { createLogger } from '@/lib/logger';

const log = createLogger('GhostPanelDetach');

/** Minimal `<webview>` surface needed for `will-detach` / `detach-ready` handshakes. */
export interface GhostPanelWebviewHandle {
  isConnected?: boolean;
  send?: (channel: string, ...args: unknown[]) => unknown;
  addEventListener: (type: string, listener: EventListener) => void;
  removeEventListener: (type: string, listener: EventListener) => void;
}

export interface RegisterGhostPanelForDetachInput {
  webview: GhostPanelWebviewHandle;
  instanceId: string;
  tabId?: string;
  /** True only for full-page `/apps/<id>` (`GhostMainViewHost`) mounts without a tabId. */
  isMainView?: boolean;
  supportsDetachHandshake: boolean;
  /** Dynamic accessors allow metadata updates without remounting the `<webview>`. */
  getTabId?: () => string | undefined;
  getSupportsDetachHandshake?: () => boolean;
  isAlive?: () => boolean;
}

export interface PrepareGhostPanelsForDetachOptions {
  reason?: GhostPanelDetachReason;
  /** Bounded wait budget (ms); defaults to and never exceeds 1500ms. */
  deadlineMs?: number;
  /** Optional DOM containers used to match mounted panels without tab IDs (e.g. root swap). */
  withinElements?: readonly (Element | null | undefined)[];
  /**
   * Optional plugin instance IDs used to match full-page `GhostMainViewHost` panels
   * (those registered without a `tabId`), without touching sidebar/task tabs of the same plugin.
   */
  mainViewInstanceIds?: readonly string[];
  /** Optional panel webviews already prepared in an earlier pass of the same operation. */
  excludeWebviews?: ReadonlySet<GhostPanelWebviewHandle>;
  /** Optional set populated with every panel webview prepared during this call. */
  recordPreparedWebviews?: Set<GhostPanelWebviewHandle>;
}

export type GhostPanelDetachOutcomeStatus =
  | 'acked'
  | 'timeout'
  | 'error'
  | 'unmounted'
  | 'already-prepared';

export interface GhostPanelDetachOutcome {
  tabId?: string;
  instanceId: string;
  status: GhostPanelDetachOutcomeStatus;
}

export interface PrepareGhostPanelsForDetachResult {
  waitedCount: number;
  ackedCount: number;
  timedOutCount: number;
  outcomes: GhostPanelDetachOutcome[];
}

const MERGE_BACK_DEDUP_WINDOW_MS = 5_000;

interface InFlightGhostPanelDetach {
  promise: Promise<GhostPanelDetachOutcome>;
  settledOutcome: GhostPanelDetachOutcome | null;
}

interface RegisteredGhostPanelEntry {
  webview: GhostPanelWebviewHandle;
  instanceId: string;
  isMainView: boolean;
  getTabId: () => string | undefined;
  getSupportsDetachHandshake: () => boolean;
  isAlive: () => boolean;
  inFlight: InFlightGhostPanelDetach | null;
  preparedClearSeq: number;
  lastPreparedReason: GhostPanelDetachReason | null;
  lastPreparedAt: number | null;
  unregisterListeners: Set<() => void>;
}

const registeredPanels = new Set<RegisteredGhostPanelEntry>();
let nextDetachRequestSeq = 0;

function observeSendRejection(result: unknown, onError: (reason: unknown) => void): void {
  if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
    void Promise.resolve(result).then(undefined, onError);
  }
}

function resolveDeadlineMs(deadlineMs: number | undefined): number {
  if (typeof deadlineMs === 'number' && Number.isFinite(deadlineMs) && deadlineMs > 0) {
    return Math.min(deadlineMs, GHOST_PANEL_DETACH_DEADLINE_MS);
  }
  return GHOST_PANEL_DETACH_DEADLINE_MS;
}

function isEntryAlive(entry: RegisteredGhostPanelEntry): boolean {
  if (entry.webview.isConnected === false) return false;
  try {
    return entry.isAlive();
  } catch {
    return false;
  }
}

function isWebviewWithinElements(
  webview: GhostPanelWebviewHandle,
  elements: readonly (Element | null | undefined)[] | undefined,
): boolean {
  if (!elements || elements.length === 0) return false;
  if (typeof Node === 'undefined' || !(webview instanceof Node)) return false;
  return elements.some((element) => element != null && element.contains(webview));
}

function findMatchingEntries(
  tabIds: readonly string[],
  withinElements?: readonly (Element | null | undefined)[],
  mainViewInstanceIds?: readonly string[],
  excludeWebviews?: ReadonlySet<GhostPanelWebviewHandle>,
): RegisteredGhostPanelEntry[] {
  const tabIdSet = new Set(tabIds);
  const mainViewInstanceIdSet = mainViewInstanceIds ? new Set(mainViewInstanceIds) : null;
  const matches: RegisteredGhostPanelEntry[] = [];
  for (const entry of registeredPanels) {
    if (excludeWebviews?.has(entry.webview)) continue;
    if (!entry.getSupportsDetachHandshake()) continue;
    if (!isEntryAlive(entry)) continue;
    const tabId = entry.getTabId();
    const matchedByTab = tabId !== undefined && tabIdSet.has(tabId);
    const matchedByElement = isWebviewWithinElements(entry.webview, withinElements);
    const matchedByMainView =
      entry.isMainView &&
      tabId === undefined &&
      mainViewInstanceIdSet !== null &&
      mainViewInstanceIdSet.has(entry.instanceId);
    if (matchedByTab || matchedByElement || matchedByMainView) {
      matches.push(entry);
    }
  }
  return matches;
}

function isSkippedPreparedEntry(
  entry: RegisteredGhostPanelEntry,
  reason: GhostPanelDetachReason,
): boolean {
  if (reason !== 'teardown' && reason !== 'merge-back') return false;
  if (entry.lastPreparedReason !== 'merge-back' || entry.inFlight !== null) return false;
  if (entry.lastPreparedAt === null) return false;
  return Date.now() - entry.lastPreparedAt <= MERGE_BACK_DEDUP_WINDOW_MS;
}

/**
 * Register a live plugin panel `<webview>` for pre-detach handshakes.
 * Returns a disposer that immediately unregisters the panel and settles any in-flight wait.
 */
export function registerGhostPanelForDetach(
  input: RegisterGhostPanelForDetachInput,
): () => void {
  const entry: RegisteredGhostPanelEntry = {
    webview: input.webview,
    instanceId: input.instanceId,
    isMainView: input.isMainView === true,
    getTabId: input.getTabId ?? (() => input.tabId),
    getSupportsDetachHandshake:
      input.getSupportsDetachHandshake ?? (() => input.supportsDetachHandshake),
    isAlive: input.isAlive ?? (() => true),
    inFlight: null,
    preparedClearSeq: 0,
    lastPreparedReason: null,
    lastPreparedAt: null,
    unregisterListeners: new Set(),
  };
  registeredPanels.add(entry);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    registeredPanels.delete(entry);
    for (const notify of [...entry.unregisterListeners]) {
      try {
        notify();
      } catch {
        // Ignore cleanup callback errors.
      }
    }
    entry.unregisterListeners.clear();
  };
}

/** Collect deduplicated `tabId`s of mounted plugin panels inside the given DOM containers. */
export function collectGhostPanelTabIdsInElements(
  elements: readonly (Element | null | undefined)[],
): string[] {
  if (elements.length === 0) return [];
  const tabIds = new Set<string>();
  for (const entry of registeredPanels) {
    if (!isEntryAlive(entry)) continue;
    const tabId = entry.getTabId();
    if (!tabId) continue;
    if (isWebviewWithinElements(entry.webview, elements)) {
      tabIds.add(tabId);
    }
  }
  return [...tabIds];
}

/** Collect deduplicated `tabId`s of all live mounted plugin panels in the current renderer. */
export function getMountedGhostPanelTabIds(): string[] {
  const tabIds = new Set<string>();
  for (const entry of registeredPanels) {
    if (!isEntryAlive(entry)) continue;
    const tabId = entry.getTabId();
    if (tabId) tabIds.add(tabId);
  }
  return [...tabIds];
}

/**
 * Synchronous fast-path check: true only when at least one affected live plugin panel
 * opted into `detachHandshake` and still needs to be notified or awaited.
 */
export function hasGhostPanelsForDetach(
  tabIds: readonly string[],
  options: Pick<
    PrepareGhostPanelsForDetachOptions,
    'reason' | 'withinElements' | 'mainViewInstanceIds' | 'excludeWebviews'
  > = {},
): boolean {
  const reason = options.reason ?? 'move';
  const matches = findMatchingEntries(
    tabIds,
    options.withinElements,
    options.mainViewInstanceIds,
    options.excludeWebviews,
  );
  return matches.some((entry) => !isSkippedPreparedEntry(entry, reason));
}

/**
 * Clear the merge-back deduplication marker if the merge IPC fails or removal is cancelled
 * and the panel stays mounted; also suppresses marking when an older in-flight handshake settles.
 * Passing `undefined` clears all registered panels in the current renderer.
 */
export function clearGhostPanelDetachPrepared(tabIds?: readonly string[]): void {
  const tabIdSet = tabIds ? new Set(tabIds) : null;
  for (const entry of registeredPanels) {
    if (tabIdSet !== null) {
      const tabId = entry.getTabId();
      if (tabId === undefined || !tabIdSet.has(tabId)) continue;
    }
    entry.preparedClearSeq += 1;
    entry.lastPreparedReason = null;
    entry.lastPreparedAt = null;
  }
}

function waitForInFlightPanelDetach(
  entry: RegisteredGhostPanelEntry,
  inFlight: InFlightGhostPanelDetach,
  reason: GhostPanelDetachReason,
  deadlineMs: number,
): Promise<GhostPanelDetachOutcome> {
  const tabId = entry.getTabId();
  const clearSeqAtStart = entry.preparedClearSeq;
  return new Promise<GhostPanelDetachOutcome>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      entry.unregisterListeners.delete(onUnregister);
    };

    const finish = (outcome: GhostPanelDetachOutcome, timedOutByCaller: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (
        !timedOutByCaller &&
        reason === 'merge-back' &&
        outcome.status !== 'unmounted' &&
        entry.inFlight === null &&
        registeredPanels.has(entry) &&
        entry.preparedClearSeq === clearSeqAtStart
      ) {
        entry.lastPreparedReason = 'merge-back';
        entry.lastPreparedAt = Date.now();
      }
      if (timedOutByCaller) {
        log.warn('plugin panel detach handshake timed out', {
          instanceId: entry.instanceId,
          reason,
          deadlineMs,
        });
      }
      resolve(outcome);
    };

    const onUnregister = () => {
      finish({ tabId, instanceId: entry.instanceId, status: 'unmounted' }, false);
    };

    if (inFlight.settledOutcome !== null) {
      finish(inFlight.settledOutcome, false);
      return;
    }

    entry.unregisterListeners.add(onUnregister);
    timer = setTimeout(() => {
      if (inFlight.settledOutcome !== null) {
        finish(inFlight.settledOutcome, false);
        return;
      }
      finish({ tabId, instanceId: entry.instanceId, status: 'timeout' }, true);
    }, deadlineMs);

    void inFlight.promise.then((outcome) => {
      finish(outcome, false);
    });
  });
}

function waitForSinglePanelDetach(
  entry: RegisteredGhostPanelEntry,
  reason: GhostPanelDetachReason,
  deadlineMs: number,
): Promise<GhostPanelDetachOutcome> {
  if (entry.inFlight) {
    return waitForInFlightPanelDetach(entry, entry.inFlight, reason, deadlineMs);
  }
  const tabId = entry.getTabId();
  if (isSkippedPreparedEntry(entry, reason)) {
    return Promise.resolve({ tabId, instanceId: entry.instanceId, status: 'already-prepared' });
  }
  entry.lastPreparedReason = null;
  entry.lastPreparedAt = null;
  if (!isEntryAlive(entry)) {
    return Promise.resolve({ tabId, instanceId: entry.instanceId, status: 'unmounted' });
  }
  if (typeof entry.webview.send !== 'function') {
    if (reason === 'merge-back') {
      entry.lastPreparedReason = 'merge-back';
      entry.lastPreparedAt = Date.now();
    }
    return Promise.resolve({ tabId, instanceId: entry.instanceId, status: 'error' });
  }

  const requestId = `panel-detach-${++nextDetachRequestSeq}`;
  const clearSeqAtStart = entry.preparedClearSeq;
  const message: GhostPanelLifecycleMessage = {
    type: GHOST_PANEL_LIFECYCLE_CHANNEL,
    phase: 'will-detach',
    reason,
    deadlineMs,
    requestId,
  };

  let settled = false;
  let inFlight: InFlightGhostPanelDetach | null = null;
  const pending = new Promise<GhostPanelDetachOutcome>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      entry.webview.removeEventListener('ipc-message', onIpcMessage);
      entry.webview.removeEventListener('render-process-gone', onGone);
      entry.unregisterListeners.delete(onUnregister);
    };

    const settle = (status: GhostPanelDetachOutcomeStatus) => {
      if (settled) return;
      settled = true;
      cleanup();
      const outcome: GhostPanelDetachOutcome = { tabId, instanceId: entry.instanceId, status };
      if (inFlight !== null) {
        inFlight.settledOutcome = outcome;
        if (entry.inFlight === inFlight) entry.inFlight = null;
      }
      if (
        reason === 'merge-back' &&
        status !== 'unmounted' &&
        entry.preparedClearSeq === clearSeqAtStart
      ) {
        entry.lastPreparedReason = 'merge-back';
        entry.lastPreparedAt = Date.now();
      }
      if (status === 'timeout') {
        log.warn('plugin panel detach handshake timed out', {
          instanceId: entry.instanceId,
          reason,
          deadlineMs,
        });
      }
      resolve(outcome);
    };

    const onIpcMessage: EventListener = (event) => {
      const ipcEvent = event as Event & { channel?: unknown; args?: unknown[] };
      if (ipcEvent.channel !== GHOST_PANEL_DETACH_READY_CHANNEL) return;
      const parsed = parseGhostPanelDetachReadyMessage(ipcEvent.args?.[0]);
      if (!parsed || parsed.requestId !== requestId) return;
      settle('acked');
    };

    const onGone: EventListener = () => {
      settle('unmounted');
    };

    const onUnregister = () => {
      settle('unmounted');
    };

    entry.webview.addEventListener('ipc-message', onIpcMessage);
    entry.webview.addEventListener('render-process-gone', onGone);
    entry.unregisterListeners.add(onUnregister);
    timer = setTimeout(() => {
      settle('timeout');
    }, deadlineMs);

    try {
      observeSendRejection(
        entry.webview.send?.(GHOST_PANEL_LIFECYCLE_CHANNEL, message),
        () => settle('error'),
      );
    } catch {
      settle('error');
    }
  });

  if (!settled) {
    inFlight = { promise: pending, settledOutcome: null };
    entry.inFlight = inFlight;
  }
  return pending;
}

/**
 * Notify all affected, opt-in plugin panels in parallel with `will-detach`, waiting until
 * every panel replies `detach-ready` or the bounded `deadlineMs` (max 1500ms) expires.
 *
 * Invariants:
 * - Never sends messages to or delays panels whose manifest omitted `detachHandshake: true`.
 * - Never blocks longer than 1500ms; errors, unmounts, or slow replies never fail the caller.
 * - Timeout is logged and reported in `timedOutCount`, never counted in `ackedCount`.
 */
export async function prepareGhostPanelsForDetach(
  tabIds: readonly string[],
  options: PrepareGhostPanelsForDetachOptions = {},
): Promise<PrepareGhostPanelsForDetachResult> {
  const reason = options.reason ?? 'move';
  const deadlineMs = resolveDeadlineMs(options.deadlineMs);
  const targets = findMatchingEntries(
    tabIds,
    options.withinElements,
    options.mainViewInstanceIds,
    options.excludeWebviews,
  );
  if (targets.length === 0) {
    return { waitedCount: 0, ackedCount: 0, timedOutCount: 0, outcomes: [] };
  }
  if (options.recordPreparedWebviews) {
    for (const entry of targets) {
      options.recordPreparedWebviews.add(entry.webview);
    }
  }

  const outcomes = await Promise.all(
    targets.map((entry) => waitForSinglePanelDetach(entry, reason, deadlineMs)),
  );
  let waitedCount = 0;
  let ackedCount = 0;
  let timedOutCount = 0;
  for (const outcome of outcomes) {
    if (outcome.status !== 'already-prepared') waitedCount += 1;
    if (outcome.status === 'acked') ackedCount += 1;
    if (outcome.status === 'timeout') timedOutCount += 1;
  }
  return { waitedCount, ackedCount, timedOutCount, outcomes };
}

/** Test-only reset for isolated unit/contract tests. */
export function __resetGhostPanelDetachRegistryForTest(): void {
  for (const entry of [...registeredPanels]) {
    for (const notify of [...entry.unregisterListeners]) {
      try {
        notify();
      } catch {
        // Ignore cleanup callback errors.
      }
    }
    entry.unregisterListeners.clear();
  }
  registeredPanels.clear();
  nextDetachRequestSeq = 0;
}
