import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { MobileAgentKind, MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import type { ComposerDraftSource } from '@/session/composerDraftSource';
import { composerDocumentQuotes } from '@/session/composerDocument';
import { usePromptRecommendationPreference } from '@/session/promptRecommendationPreference';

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
  const hasComposerContent = useSyncExternalStore(composerSource?.subscribe ?? subscribeEmptyComposer, () => {
    const snapshot = composerSource?.getSnapshot();
    return !!snapshot && (!!snapshot.draft.trim() || composerDocumentQuotes(snapshot.document).length > 0);
  });
  const displayBlocked = completedReply === false || hasAttachments || hasTerminalError || voiceIsBusy || queueEditing;
  const blocked = hasComposerContent || displayBlocked;
  const [result, setResult] = useState<{ scope: string; revision: number; prompt: string } | null>(null);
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
    // A committed swipe can finish after the visible task or reply has changed.
    const consumed = consumedRevisions.get(scope);
    if (revision && (consumed === undefined || revision > consumed)) {
      consumedRevisions.set(scope, revision);
    }
    const latest = current.current;
    if (latest.scope !== scope || latest.revision !== revision || latest.running) return;
    observed.current.sawRunning = false;
    observed.current.liveRevision = null;
    setResult(previous => previous?.scope === scope && previous.revision === revision ? null : previous);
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
    if (run.sawRunning && revision != null && revision > run.revisionAtStart) {
      run.liveRevision = revision;
    }
    if (!deviceId || !sessionId || !agentKind || !revision || consumedRevisions.get(scope) === revision) return;
    if (hasTerminalError) {
      run.sawRunning = false;
      run.liveRevision = null;
      consumedRevisions.set(scope, revision);
      setResult(null);
      return;
    }
    if (!enabled || !available || blocked || (result?.scope === scope && result.revision === revision)) return;
    const cacheOnly = !completedReply && run.liveRevision !== revision;
    const previous = request.current;
    const recovering = previous?.scope === scope && previous.revision === revision
      && previous.cacheOnly === cacheOnly;
    if (recovering && (!previous.failed || previous.recoveryGeneration === connection.current.generation)) return;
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
            timer = setTimeout(predict, CACHE_RETRY_DELAYS_MS[retry++]);
          }
        }).catch(() => {
          if (!isCurrent()) return;
          attempt.failed = true;
          setSettledAttempt((value) => value + 1);
        });
    };
    cancelPending.current = () => { cancelled = true; clearTimeout(timer); };
    timer = setTimeout(predict, 500);
    return () => {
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
