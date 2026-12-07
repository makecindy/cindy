import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { MobileAgentKind, MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import type { ComposerDraftSource } from '@/session/composerDraftSource';
import { composerDocumentQuotes } from '@/session/composerDocument';
import { usePromptRecommendationPreference } from '@/session/promptRecommendationPreference';

// Runtime-only consumption survives page remounts; owner/device/task are all part of the key.
const consumedRevisions = new Map<string, number>();
const subscribeEmptyComposer = () => () => {};
const CACHE_RETRY_DELAYS_MS = [1_000, 3_000, 5_000];

export function usePromptRecommendation({ ownerId, deviceId, sessionId, agentKind, revision, running, maker,
  composerSource, hasAttachments = false, hasTerminalError = false, voiceIsBusy = false, queueEditing = false,
  completedReply, available = true, connectionEpoch = 0 }: {
  ownerId?: string;
  deviceId: string;
  sessionId: string;
  agentKind: MobileAgentKind | 'acp' | null;
  revision?: number | null;
  running: boolean;
  /** Hydrated timeline ends in a completed assistant reply. Unknown keeps the legacy cache lookup. */
  completedReply?: boolean;
  available?: boolean;
  connectionEpoch?: number;
  composerSource?: ComposerDraftSource;
  hasAttachments?: boolean;
  hasTerminalError?: boolean;
  voiceIsBusy?: boolean;
  queueEditing?: boolean;
  maker: Pick<MobileMakerTransport, 'predictNextPrompt'>;
}) {
  const preference = usePromptRecommendationPreference();
  const enabled = preference.ready && preference.enabled;
  const scope = JSON.stringify([ownerId, deviceId, sessionId]);
  // Subscribe to occupancy, not the draft string: typing need not redraw the task.
  const hasComposerContent = useSyncExternalStore(composerSource?.subscribe ?? subscribeEmptyComposer, () => {
    const snapshot = composerSource?.getSnapshot();
    return !!snapshot && (!!snapshot.draft.trim() || composerDocumentQuotes(snapshot.document).length > 0);
  });
  // Retention is separate from eligibility. All non-draft blockers hide cached
  // results too; only ordinary draft visibility belongs to the composer UI.
  const displayBlocked = completedReply === false || hasAttachments || hasTerminalError || voiceIsBusy || queueEditing;
  const blocked = hasComposerContent || displayBlocked;
  const [result, setResult] = useState<{ scope: string; revision: number; prompt: string } | null>(null);
  // The transport is recreated when the device-link context refreshes. Keep the
  // latest callable without treating that refresh as a new recommendation run.
  const makerRef = useRef(maker);
  makerRef.current = maker;
  const request = useRef<{
    scope: string; revision: number; cacheOnly: boolean; recoveryGeneration: number; failed: boolean;
  } | null>(null);
  const connection = useRef({ available, connectionEpoch, generation: 0 });
  const paidRequest = useRef<{ scope: string; revision: number } | null>(null);
  const [settledAttempt, setSettledAttempt] = useState(0);
  const cancelPending = useRef<(() => void) | null>(null);
  useEffect(() => () => { request.current = null; cancelPending.current?.(); }, []);
  const observed = useRef({
    scope,
    running: false,
    sawRunning: false,
    revisionAtStart: 0,
    liveRevision: null as number | null,
  });
  const current = useRef({ scope, revision, running, blocked, hasTerminalError, available, enabled });
  current.current = { scope, revision, running, blocked, hasTerminalError, available, enabled };
  const dismiss = useCallback(() => {
    if (revision) consumedRevisions.set(scope, revision);
    observed.current.sawRunning = false;
    observed.current.liveRevision = null;
    setResult(null);
  }, [scope, revision]);

  useEffect(() => {
    if (connection.current.available !== available || connection.current.connectionEpoch !== connectionEpoch) {
      connection.current = { available, connectionEpoch, generation: connection.current.generation + 1 };
    }
    if (observed.current.scope !== scope) {
      observed.current = {
        scope,
        running: false,
        sawRunning: false,
        revisionAtStart: 0,
        liveRevision: null,
      };
      request.current = null;
      paidRequest.current = null;
      setResult(null);
    }
    const run = observed.current;
    // Loading only defers requests; a known opt-out discards the live run.
    if (preference.ready && !enabled) {
      cancelPending.current?.();
      run.running = false;
      run.sawRunning = false;
      run.liveRevision = null;
      request.current = null;
      setResult(null);
      return;
    }
    if (running) {
      if (!run.running) {
        // A fresh running edge starts a new completion generation. A dismissal
        // from the previous generation must not suppress this one.
        consumedRevisions.delete(scope);
        run.sawRunning = true;
        run.revisionAtStart = revision ?? 0;
        run.liveRevision = null;
        request.current = null;
        paidRequest.current = null;
        setResult(null);
      }
      run.running = true;
      return;
    }
    run.running = false;
    // Preserve the live completion path for older hosts. Keep waiting if
    // stopped arrives before its revision. The completion timestamp can settle
    // more than once during debounce; consume the live run only on dispatch.
    // Later metadata refreshes cannot authorize a second paid request.
    if (run.sawRunning && revision != null && revision > run.revisionAtStart) {
      run.liveRevision = revision;
    }
    if (!deviceId || !sessionId || !agentKind || !revision || consumedRevisions.get(scope) === revision) return;
    if (hasTerminalError) {
      // Failed turns are ineligible; ordinary composer interaction only hides.
      run.sawRunning = false;
      run.liveRevision = null;
      consumedRevisions.set(scope, revision);
      setResult(null);
      return;
    }
    if (!enabled || !available || blocked || (result?.scope === scope && result.revision === revision)) return;
    // The host joins concurrent opens by revision, including the first open after every client slept.
    const cacheOnly = !completedReply && run.liveRevision !== revision;
    const previous = request.current;
    const recovering = previous?.scope === scope && previous.revision === revision
      && previous.cacheOnly === cacheOnly;
    if (recovering && (!previous.failed || previous.recoveryGeneration === connection.current.generation)) return;
    // A lost response does not mean the host did not generate a recommendation.
    // Retry only after connectivity changes, and only read the host's cache.
    const requestCacheOnly = cacheOnly
      || (paidRequest.current?.scope === scope && paidRequest.current.revision === revision);
    const attempt = { scope, revision, cacheOnly, recoveryGeneration: connection.current.generation, failed: false };
    request.current = attempt;
    let cancelled = false;
    let started = false;
    let retry = 0;
    let timer: ReturnType<typeof setTimeout>;
    const isCurrent = () => {
      const latest = current.current;
      return request.current === attempt && latest.scope === scope && latest.revision === revision
        && latest.enabled && !latest.running && !latest.hasTerminalError && consumedRevisions.get(scope) !== revision;
    };
    const predict = () => {
      if (cancelled || (!started && current.current.blocked) || !isCurrent()) return;
      if (!current.current.available) {
        attempt.failed = true;
        return;
      }
      started = true;
      if (!requestCacheOnly) {
        run.sawRunning = false;
        paidRequest.current = { scope, revision };
      }
      void makerRef.current.predictNextPrompt({ sessionId, agentKind, turnGen: 0, completionRevision: revision, cacheOnly: requestCacheOnly })
        .then(({ prompt, retryable }) => {
          if (!isCurrent()) return;
          if (prompt) setResult({ scope, revision, prompt });
          else if ((requestCacheOnly || retryable) && retry < CACHE_RETRY_DELAYS_MS.length) {
            // A peer may create the cache after our lookup, or the host may still be sealing the turn.
            timer = setTimeout(predict, CACHE_RETRY_DELAYS_MS[retry++]);
          }
        }).catch(() => {
          if (!isCurrent()) return;
          attempt.failed = true;
          // The old request can settle after reconnect. Recheck that already
          // observed recovery without replaying requests on ordinary renders.
          setSettledAttempt((value) => value + 1);
        });
    };
    cancelPending.current = () => { cancelled = true; clearTimeout(timer); };
    timer = setTimeout(predict, 500);
    return () => {
      // Once dispatched, keep the result even if editing hides the capsule.
      // Its bounded cache-only retries can finish while hidden too; typing must
      // neither strand a cache miss nor restart a paid prediction.
      if (!started || !isCurrent()) {
        cancelled = true;
        clearTimeout(timer);
      }
      if (!started && request.current === attempt) request.current = null;
    };
  }, [scope, deviceId, sessionId, agentKind, revision, running, blocked, hasTerminalError, result,
    available, connectionEpoch, settledAttempt, enabled, preference.ready, completedReply]);

  return {
    prompt: enabled && !running && !displayBlocked && result?.scope === scope && result.revision === revision
      && consumedRevisions.get(scope) !== revision ? result.prompt : null,
    dismiss,
  };
}
