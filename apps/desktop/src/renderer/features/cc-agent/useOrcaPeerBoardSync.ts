import { useCallback, useEffect, useRef, useState } from 'react';
import {
  applyBoardDelta,
  applyBoardLiveQueueOverlay,
  applyBoardSnapshot,
  beginBoardLiveQueueLoad,
  beginBoardSnapshotLoad,
  clearBoardStateForFailure,
  createEmptyOrcaBoardState,
  decideBoardEventAction,
  type OrcaBoardCallerRole,
  type OrcaBoardChannelKind,
  type OrcaBoardClientState,
  type OrcaBoardMessageDetailResponse,
  type OrcaBoardPendingReviewItem,
} from '@cindy/maker-shared/orca-peer-board-sync';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

const DEFAULT_SNAPSHOT_LIMIT = 50;
const DEFAULT_DELTA_LIMIT = 200;
const MAX_DELTA_DRAIN_PAGES = 16;

export interface OrcaPeerBoardReadCounts {
  snapshots: number;
  pages: number;
  deltas: number;
  liveQueues: number;
  pendingReviews: number;
  details: number;
}

export interface UseOrcaPeerBoardSyncParams {
  open: boolean;
  enabled: boolean;
  accountScopeId?: string;
  teamId: string;
  callerSessionId: string;
  callerRole: OrcaBoardCallerRole;
  channelKind: OrcaBoardChannelKind | null;
  pageSize?: number;
}

export interface OrcaPeerBoardDetailState {
  messageId: string | null;
  loading: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  detail: OrcaBoardMessageDetailResponse | null;
}

export interface UseOrcaPeerBoardSyncResult {
  state: OrcaBoardClientState;
  pendingReviews: OrcaBoardPendingReviewItem[];
  loadingMore: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  detailState: OrcaPeerBoardDetailState;
  readCounts: OrcaPeerBoardReadCounts;
  reload: () => Promise<void>;
  loadMoreHistory: () => Promise<void>;
  loadMessageDetail: (messageId: string) => Promise<void>;
  clearMessageDetail: () => void;
}

function buildScopeKey(params: {
  ownerGen: DataOwnerGeneration;
  accountScopeId: string;
  teamId: string;
  callerSessionId: string;
  callerRole: OrcaBoardCallerRole;
  channelKind: OrcaBoardChannelKind | null;
}): string {
  return `${params.ownerGen.dataOwnerId ?? ''}:${params.ownerGen.generation}::${params.accountScopeId}::${params.teamId}::${params.callerSessionId}::${params.callerRole}::${params.channelKind ?? 'all'}`;
}

export function useOrcaPeerBoardSync(params: UseOrcaPeerBoardSyncParams): UseOrcaPeerBoardSyncResult {
  const {
    open,
    enabled,
    accountScopeId = '',
    teamId,
    callerSessionId,
    callerRole,
    channelKind,
    pageSize = DEFAULT_SNAPSHOT_LIMIT,
  } = params;

  const [ownerVersion, setOwnerVersion] = useState(() => getDataOwnerGeneration());
  const [boardState, setBoardState] = useState<OrcaBoardClientState>(() =>
    createEmptyOrcaBoardState({
      accountScopeId,
      teamId,
      callerSessionId,
      callerRole,
      channelKind,
    }),
  );
  const [pendingReviews, setPendingReviews] = useState<OrcaBoardPendingReviewItem[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [detailState, setDetailState] = useState<OrcaPeerBoardDetailState>({
    messageId: null,
    loading: false,
    errorCode: null,
    errorMessage: null,
    detail: null,
  });

  const mountedRef = useRef(true);
  const stateRef = useRef<OrcaBoardClientState>(boardState);
  const activeScopeKeyRef = useRef<string>(
    buildScopeKey({
      ownerGen: ownerVersion,
      accountScopeId,
      teamId,
      callerSessionId,
      callerRole,
      channelKind,
    }),
  );
  const nextDeltaRunIdRef = useRef(0);
  const activeDeltaRunIdRef = useRef<number | null>(null);
  const deltaDirtyRef = useRef(false);
  const deltaQueuedMicrotaskRef = useRef(false);
  const activeLiveQueueTokenRef = useRef<number | null>(null);
  const liveQueueDirtyRef = useRef(false);
  const liveQueueDirtyNeedsReviewsRef = useRef(false);
  const liveQueueQueuedMicrotaskRef = useRef(false);
  const activePageOriginKeyRef = useRef<string | null>(null);
  const detailSeqRef = useRef(0);
  const detailCacheRef = useRef<Map<string, OrcaBoardMessageDetailResponse>>(new Map());
  const scheduleDeltaSyncRef = useRef<() => void>(() => undefined);
  const scheduleLiveQueueRefreshRef = useRef<(includeReviews: boolean) => void>(() => undefined);
  const readCountsRef = useRef<OrcaPeerBoardReadCounts>({
    snapshots: 0,
    pages: 0,
    deltas: 0,
    liveQueues: 0,
    pendingReviews: 0,
    details: 0,
  });

  const commitState = useCallback((next: OrcaBoardClientState) => {
    stateRef.current = next;
    if (mountedRef.current) {
      setBoardState(next);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => subscribeDataOwnerGeneration(() => {
    if (!mountedRef.current) return;
    setOwnerVersion(getDataOwnerGeneration());
  }), []);

  const isSnapshotTokenCurrent = useCallback((scopeKey: string, ownerGen: DataOwnerGeneration, loadToken: number): boolean => {
    return (
      mountedRef.current
      && isDataOwnerGenerationCurrent(ownerGen)
      && activeScopeKeyRef.current === scopeKey
      && stateRef.current.snapshotLoadToken === loadToken
    );
  }, []);

  const isLiveQueueTokenCurrent = useCallback(
    (scopeKey: string, ownerGen: DataOwnerGeneration, snapshotLoadToken: number, liveQueueToken: number): boolean => {
      return (
        mountedRef.current
        && isDataOwnerGenerationCurrent(ownerGen)
        && activeScopeKeyRef.current === scopeKey
        && stateRef.current.snapshotLoadToken === snapshotLoadToken
        && stateRef.current.liveQueueLoadToken === liveQueueToken
      );
    },
    [],
  );

  const applyGuardedFailure = useCallback(
    (
      scopeKey: string,
      ownerGen: DataOwnerGeneration,
      snapshotLoadToken: number,
      code: string,
      message: string,
      liveQueueToken?: number,
    ) => {
      const stillValid = liveQueueToken !== undefined
        ? isLiveQueueTokenCurrent(scopeKey, ownerGen, snapshotLoadToken, liveQueueToken)
        : isSnapshotTokenCurrent(scopeKey, ownerGen, snapshotLoadToken);
      if (!stillValid) return;
      const cleared = clearBoardStateForFailure(stateRef.current, code);
      const nextState =
        liveQueueToken === undefined && !cleared.needsFullReset && cleared.loadingSnapshot
          ? { ...cleared, loadingSnapshot: false }
          : cleared;
      commitState(nextState);
      if (nextState.needsFullReset) {
        setPendingReviews([]);
        detailCacheRef.current.clear();
        setDetailState({ messageId: null, loading: false, errorCode: null, errorMessage: null, detail: null });
      }
      setErrorCode(code);
      setErrorMessage(message);
    },
    [commitState, isLiveQueueTokenCurrent, isSnapshotTokenCurrent],
  );

  const fetchPendingReviewsForToken = useCallback(
    async (scopeKey: string, ownerGen: DataOwnerGeneration, snapshotLoadToken: number): Promise<void> => {
      const api = window.electronAPI?.orcaPeerCollab;
      if (!api?.listPendingReviews) return;
      readCountsRef.current.pendingReviews += 1;
      try {
        const res = await api.listPendingReviews({
          teamId,
          callerSessionId,
          callerRole,
        });
        if (!isSnapshotTokenCurrent(scopeKey, ownerGen, snapshotLoadToken)) return;
        if (!res.ok) {
          applyGuardedFailure(scopeKey, ownerGen, snapshotLoadToken, res.errorCode, res.message);
          return;
        }
        setPendingReviews(res.reviews);
      } catch (err) {
        if (!isSnapshotTokenCurrent(scopeKey, ownerGen, snapshotLoadToken)) return;
        const message = err instanceof Error ? err.message : String(err);
        setErrorCode('READ_FAILED');
        setErrorMessage(message);
      }
    },
    [applyGuardedFailure, callerRole, callerSessionId, isSnapshotTokenCurrent, teamId],
  );

  const loadSnapshotInternal = useCallback(
    async (baseState?: OrcaBoardClientState): Promise<void> => {
      const api = window.electronAPI?.orcaPeerCollab;
      if (!open || !enabled || !teamId || !callerSessionId || !api?.getBoardSnapshot) return;

      const ownerGen = getDataOwnerGeneration();
      const scopeKey = buildScopeKey({
        ownerGen,
        accountScopeId,
        teamId,
        callerSessionId,
        callerRole,
        channelKind,
      });
      activeScopeKeyRef.current = scopeKey;
      activeDeltaRunIdRef.current = null;
      deltaDirtyRef.current = false;
      deltaQueuedMicrotaskRef.current = false;
      activeLiveQueueTokenRef.current = null;
      liveQueueDirtyRef.current = false;
      liveQueueDirtyNeedsReviewsRef.current = false;
      liveQueueQueuedMicrotaskRef.current = false;
      activePageOriginKeyRef.current = null;
      detailSeqRef.current += 1;
      detailCacheRef.current.clear();

      const seedState = baseState ?? stateRef.current;
      const started = beginBoardSnapshotLoad(seedState);
      commitState(started.state);
      setLoadingMore(false);
      setErrorCode(null);
      setErrorMessage(null);

      const loadToken = started.loadToken;
      readCountsRef.current.snapshots += 1;
      const snapshotPromise = api.getBoardSnapshot({
        teamId,
        callerSessionId,
        callerRole,
        channelKind,
        limit: pageSize,
        includeLinks: true,
        includeLiveQueue: true,
      });
      const reviewsPromise = fetchPendingReviewsForToken(scopeKey, ownerGen, loadToken);

      try {
        const res = await snapshotPromise;
        if (!isSnapshotTokenCurrent(scopeKey, ownerGen, loadToken)) return;
        if (!res.ok) {
          applyGuardedFailure(scopeKey, ownerGen, loadToken, res.errorCode, res.message);
          return;
        }
        const current = stateRef.current;
        const baseForApply =
          current.accountScopeId === '' && res.cursor.accountScopeId
            ? { ...current, accountScopeId: res.cursor.accountScopeId }
            : current;
        const applied = applyBoardSnapshot(baseForApply, res, { loadToken });
        commitState(applied);
        setErrorCode(null);
        setErrorMessage(null);
        if (applied.needsFullReset) {
          void loadSnapshotInternal(applied);
          return;
        }
        await reviewsPromise;
        if (!isSnapshotTokenCurrent(scopeKey, ownerGen, loadToken) || stateRef.current.needsFullReset) {
          return;
        }
        if (deltaDirtyRef.current) {
          deltaDirtyRef.current = false;
          scheduleDeltaSyncRef.current();
        }
        if (liveQueueDirtyRef.current) {
          const needReviews = liveQueueDirtyNeedsReviewsRef.current;
          liveQueueDirtyRef.current = false;
          liveQueueDirtyNeedsReviewsRef.current = false;
          scheduleLiveQueueRefreshRef.current(needReviews);
        }
      } catch (err) {
        if (!isSnapshotTokenCurrent(scopeKey, ownerGen, loadToken)) return;
        const message = err instanceof Error ? err.message : String(err);
        commitState({ ...stateRef.current, loadingSnapshot: false });
        setErrorCode('READ_FAILED');
        setErrorMessage(message);
      }
    },
    [
      accountScopeId,
      applyGuardedFailure,
      callerRole,
      callerSessionId,
      channelKind,
      commitState,
      enabled,
      fetchPendingReviewsForToken,
      isSnapshotTokenCurrent,
      open,
      pageSize,
      teamId,
    ],
  );

  const runLiveQueueRefreshNow = useCallback(
    async (includeReviews: boolean): Promise<void> => {
      const api = window.electronAPI?.orcaPeerCollab;
      if (!open || !enabled || !teamId || !callerSessionId || !api?.getBoardLiveQueue) return;
      if (stateRef.current.needsFullReset) return;
      if (stateRef.current.loadingSnapshot) {
        liveQueueDirtyRef.current = true;
        if (includeReviews) liveQueueDirtyNeedsReviewsRef.current = true;
        return;
      }
      if (!stateRef.current.cursor) return;
      if (activeLiveQueueTokenRef.current !== null) {
        liveQueueDirtyRef.current = true;
        if (includeReviews) liveQueueDirtyNeedsReviewsRef.current = true;
        return;
      }

      const ownerGen = getDataOwnerGeneration();
      const scopeKey = activeScopeKeyRef.current;
      const snapshotLoadToken = stateRef.current.snapshotLoadToken;
      const started = beginBoardLiveQueueLoad(stateRef.current);
      commitState(started.state);
      const liveQueueToken = started.liveQueueToken;
      activeLiveQueueTokenRef.current = liveQueueToken;

      try {
        readCountsRef.current.liveQueues += 1;
        const queuePromise = api.getBoardLiveQueue({
          teamId,
          callerSessionId,
          callerRole,
        });
        const reviewPromise = includeReviews
          ? fetchPendingReviewsForToken(scopeKey, ownerGen, snapshotLoadToken)
          : Promise.resolve();

        const res = await queuePromise;
        if (!isLiveQueueTokenCurrent(scopeKey, ownerGen, snapshotLoadToken, liveQueueToken)) {
          return;
        }
        if (!res.ok) {
          applyGuardedFailure(scopeKey, ownerGen, snapshotLoadToken, res.errorCode, res.message, liveQueueToken);
          return;
        }
        const next = applyBoardLiveQueueOverlay(stateRef.current, res.liveQueue, { liveQueueToken });
        commitState(next);
        if (next.needsFullReset) {
          void loadSnapshotInternal(next);
          return;
        }
        await reviewPromise;
      } catch (err) {
        if (!isLiveQueueTokenCurrent(scopeKey, ownerGen, snapshotLoadToken, liveQueueToken)) {
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        setErrorCode('READ_FAILED');
        setErrorMessage(message);
      } finally {
        if (activeLiveQueueTokenRef.current === liveQueueToken) {
          activeLiveQueueTokenRef.current = null;
          if (
            liveQueueDirtyRef.current
            && mountedRef.current
            && isDataOwnerGenerationCurrent(ownerGen)
            && activeScopeKeyRef.current === scopeKey
            && stateRef.current.snapshotLoadToken === snapshotLoadToken
            && !stateRef.current.needsFullReset
            && !stateRef.current.loadingSnapshot
          ) {
            const nextIncludeReviews = liveQueueDirtyNeedsReviewsRef.current;
            liveQueueDirtyRef.current = false;
            liveQueueDirtyNeedsReviewsRef.current = false;
            void runLiveQueueRefreshNow(nextIncludeReviews);
          } else {
            liveQueueDirtyRef.current = false;
            liveQueueDirtyNeedsReviewsRef.current = false;
          }
        }
      }
    },
    [
      applyGuardedFailure,
      callerRole,
      callerSessionId,
      commitState,
      enabled,
      fetchPendingReviewsForToken,
      isLiveQueueTokenCurrent,
      loadSnapshotInternal,
      open,
      teamId,
    ],
  );

  const scheduleLiveQueueRefresh = useCallback(
    (includeReviews: boolean) => {
      if (stateRef.current.loadingSnapshot || activeLiveQueueTokenRef.current !== null) {
        liveQueueDirtyRef.current = true;
        if (includeReviews) liveQueueDirtyNeedsReviewsRef.current = true;
        return;
      }
      if (includeReviews) liveQueueDirtyNeedsReviewsRef.current = true;
      if (liveQueueQueuedMicrotaskRef.current) return;
      liveQueueQueuedMicrotaskRef.current = true;
      queueMicrotask(() => {
        liveQueueQueuedMicrotaskRef.current = false;
        const needReviews = liveQueueDirtyNeedsReviewsRef.current;
        liveQueueDirtyNeedsReviewsRef.current = false;
        void runLiveQueueRefreshNow(needReviews);
      });
    },
    [runLiveQueueRefreshNow],
  );

  const runDeltaSyncNow = useCallback(async (): Promise<void> => {
    const api = window.electronAPI?.orcaPeerCollab;
    if (!open || !enabled || !teamId || !callerSessionId || !api?.syncBoardDelta) return;
    if (stateRef.current.needsFullReset) return;
    if (stateRef.current.loadingSnapshot) {
      deltaDirtyRef.current = true;
      return;
    }
    if (!stateRef.current.cursor) {
      void loadSnapshotInternal();
      return;
    }
    if (activeDeltaRunIdRef.current !== null) {
      deltaDirtyRef.current = true;
      return;
    }

    const runId = ++nextDeltaRunIdRef.current;
    activeDeltaRunIdRef.current = runId;
    const ownerGen = getDataOwnerGeneration();
    const scopeKey = activeScopeKeyRef.current;
    const loadToken = stateRef.current.snapshotLoadToken;
    let shouldRefreshReviews = false;

    try {
      for (let page = 0; page < MAX_DELTA_DRAIN_PAGES; page += 1) {
        if (!isSnapshotTokenCurrent(scopeKey, ownerGen, loadToken)) return;
        const cur = stateRef.current.cursor;
        if (!cur) return;
        const cursorChannelKind = cur.channelKind ?? null;
        readCountsRef.current.deltas += 1;
        const res = await api.syncBoardDelta({
          teamId,
          callerSessionId,
          callerRole,
          afterSeq: cur.afterSeq,
          accountScopeId: cur.accountScopeId,
          hostInstanceId: cur.hostInstanceId,
          dbInstanceId: cur.dbInstanceId,
          syncEpoch: cur.syncEpoch,
          teamCreatedAt: cur.teamCreatedAt,
          boardEpoch: cur.boardEpoch,
          channelKind: cursorChannelKind,
          cursorChannelKind,
          limit: DEFAULT_DELTA_LIMIT,
          includeLinks: true,
        });
        if (!isSnapshotTokenCurrent(scopeKey, ownerGen, loadToken)) return;
        if (!res.ok) {
          applyGuardedFailure(scopeKey, ownerGen, loadToken, res.errorCode, res.message);
          return;
        }
        if (
          res.changes.some(
            (item) =>
              item.channelKind === 'lead_report'
              || item.messageKind === 'correction'
              || item.reviewNotices !== null,
          )
        ) {
          shouldRefreshReviews = true;
        }
        const next = applyBoardDelta(stateRef.current, res, { loadToken });
        commitState(next);
        if (next.needsFullReset) {
          void loadSnapshotInternal(next);
          return;
        }
        if (!res.hasMore && !next.hasMoreDelta) {
          break;
        }
      }
      if (shouldRefreshReviews && isSnapshotTokenCurrent(scopeKey, ownerGen, loadToken)) {
        await fetchPendingReviewsForToken(scopeKey, ownerGen, loadToken);
      }
    } catch (err) {
      if (!isSnapshotTokenCurrent(scopeKey, ownerGen, loadToken)) return;
      const message = err instanceof Error ? err.message : String(err);
      setErrorCode('READ_FAILED');
      setErrorMessage(message);
    } finally {
      if (activeDeltaRunIdRef.current === runId) {
        activeDeltaRunIdRef.current = null;
        if (
          deltaDirtyRef.current
          && isSnapshotTokenCurrent(scopeKey, ownerGen, loadToken)
          && !stateRef.current.needsFullReset
          && !stateRef.current.loadingSnapshot
        ) {
          deltaDirtyRef.current = false;
          void runDeltaSyncNow();
        } else {
          deltaDirtyRef.current = false;
        }
      }
    }
  }, [
    applyGuardedFailure,
    callerRole,
    callerSessionId,
    commitState,
    enabled,
    fetchPendingReviewsForToken,
    isSnapshotTokenCurrent,
    loadSnapshotInternal,
    open,
    teamId,
  ]);

  const scheduleDeltaSync = useCallback(() => {
    if (stateRef.current.loadingSnapshot || activeDeltaRunIdRef.current !== null) {
      deltaDirtyRef.current = true;
      return;
    }
    if (deltaQueuedMicrotaskRef.current) return;
    deltaQueuedMicrotaskRef.current = true;
    queueMicrotask(() => {
      deltaQueuedMicrotaskRef.current = false;
      void runDeltaSyncNow();
    });
  }, [runDeltaSyncNow]);

  scheduleDeltaSyncRef.current = scheduleDeltaSync;
  scheduleLiveQueueRefreshRef.current = scheduleLiveQueueRefresh;

  const loadMoreHistory = useCallback(async (): Promise<void> => {
    const api = window.electronAPI?.orcaPeerCollab;
    const current = stateRef.current;
    if (
      !open
      || !enabled
      || !api?.getBoardSnapshot
      || current.loadingSnapshot
      || current.needsFullReset
      || !current.hasMoreHistory
      || !current.nextBeforeCursor
    ) {
      return;
    }
    const expectedBeforeCursor = current.nextBeforeCursor;
    if (
      !Number.isFinite(expectedBeforeCursor.createdAt)
      || typeof expectedBeforeCursor.id !== 'string'
      || expectedBeforeCursor.id.trim().length === 0
    ) {
      return;
    }
    const originKey = `${expectedBeforeCursor.createdAt}:${expectedBeforeCursor.id}`;
    if (activePageOriginKeyRef.current === originKey) return;

    const ownerGen = getDataOwnerGeneration();
    const scopeKey = activeScopeKeyRef.current;
    const loadToken = current.snapshotLoadToken;
    activePageOriginKeyRef.current = originKey;
    setLoadingMore(true);

    try {
      readCountsRef.current.pages += 1;
      const res = await api.getBoardSnapshot({
        teamId,
        callerSessionId,
        callerRole,
        channelKind,
        beforeCursor: expectedBeforeCursor,
        limit: pageSize,
        includeLinks: false,
        includeLiveQueue: false,
      });
      if (!isSnapshotTokenCurrent(scopeKey, ownerGen, loadToken)) return;
      if (!res.ok) {
        applyGuardedFailure(scopeKey, ownerGen, loadToken, res.errorCode, res.message);
        return;
      }
      const next = applyBoardSnapshot(stateRef.current, res, {
        appendPage: true,
        loadToken,
        expectedBeforeCursor,
      });
      commitState(next);
      if (next.needsFullReset) {
        void loadSnapshotInternal(next);
        return;
      }
      if (next.hasMoreDelta) {
        scheduleDeltaSync();
      }
    } catch (err) {
      if (!isSnapshotTokenCurrent(scopeKey, ownerGen, loadToken)) return;
      const message = err instanceof Error ? err.message : String(err);
      setErrorCode('READ_FAILED');
      setErrorMessage(message);
    } finally {
      if (activePageOriginKeyRef.current === originKey) {
        activePageOriginKeyRef.current = null;
      }
      if (isSnapshotTokenCurrent(scopeKey, ownerGen, loadToken)) {
        setLoadingMore(false);
      }
    }
  }, [
    applyGuardedFailure,
    callerRole,
    callerSessionId,
    channelKind,
    commitState,
    enabled,
    isSnapshotTokenCurrent,
    loadSnapshotInternal,
    open,
    pageSize,
    scheduleDeltaSync,
    teamId,
  ]);

  const loadMessageDetail = useCallback(
    async (messageId: string): Promise<void> => {
      const api = window.electronAPI?.orcaPeerCollab;
      if (!open || !enabled || !api?.getMessageDetail || !messageId.trim()) return;
      const ownerGen = getDataOwnerGeneration();
      const scopeKey = activeScopeKeyRef.current;
      const snapshotLoadToken = stateRef.current.snapshotLoadToken;
      const known = stateRef.current.messagesById[messageId];
      const cacheKey = `${scopeKey}::${messageId}::${known?.changeSeq ?? 'x'}::${known?.revision ?? 'x'}`;
      const cached = detailCacheRef.current.get(cacheKey);
      if (cached) {
        setDetailState({
          messageId,
          loading: false,
          errorCode: null,
          errorMessage: null,
          detail: cached,
        });
        return;
      }

      const seq = ++detailSeqRef.current;
      setDetailState({
        messageId,
        loading: true,
        errorCode: null,
        errorMessage: null,
        detail: null,
      });

      try {
        readCountsRef.current.details += 1;
        const res = await api.getMessageDetail({
          teamId,
          messageId,
          callerSessionId,
          callerRole,
        });
        if (!isSnapshotTokenCurrent(scopeKey, ownerGen, snapshotLoadToken) || seq !== detailSeqRef.current) {
          return;
        }
        if (!res.ok) {
          if (
            res.errorCode === 'FEATURE_DISABLED'
            || res.errorCode === 'PEER_COLLAB_DISABLED'
            || res.errorCode === 'NOT_AUTHORIZED'
            || res.errorCode === 'OWNER_CHANGED'
            || res.errorCode === 'TEAM_NOT_FOUND'
          ) {
            applyGuardedFailure(scopeKey, ownerGen, snapshotLoadToken, res.errorCode, res.message);
            return;
          }
          setDetailState({
            messageId,
            loading: false,
            errorCode: res.errorCode,
            errorMessage: res.message,
            detail: null,
          });
          return;
        }
        detailCacheRef.current.set(cacheKey, res);
        setDetailState({
          messageId,
          loading: false,
          errorCode: null,
          errorMessage: null,
          detail: res,
        });
      } catch (err) {
        if (!isSnapshotTokenCurrent(scopeKey, ownerGen, snapshotLoadToken) || seq !== detailSeqRef.current) {
          return;
        }
        setDetailState({
          messageId,
          loading: false,
          errorCode: 'READ_FAILED',
          errorMessage: err instanceof Error ? err.message : String(err),
          detail: null,
        });
      }
    },
    [applyGuardedFailure, callerRole, callerSessionId, enabled, isSnapshotTokenCurrent, open, teamId],
  );

  const clearMessageDetail = useCallback(() => {
    detailSeqRef.current += 1;
    setDetailState({
      messageId: null,
      loading: false,
      errorCode: null,
      errorMessage: null,
      detail: null,
    });
  }, []);

  useEffect(() => {
    const baseEmpty = createEmptyOrcaBoardState({
      accountScopeId,
      teamId,
      callerSessionId,
      callerRole,
      channelKind,
    });
    const empty: OrcaBoardClientState = {
      ...baseEmpty,
      snapshotLoadToken: stateRef.current.snapshotLoadToken,
      liveQueueLoadToken: stateRef.current.liveQueueLoadToken,
    };
    const scopeKey = buildScopeKey({
      ownerGen: ownerVersion,
      accountScopeId,
      teamId,
      callerSessionId,
      callerRole,
      channelKind,
    });
    activeScopeKeyRef.current = scopeKey;
    detailSeqRef.current += 1;
    detailCacheRef.current.clear();
    setPendingReviews([]);
    setDetailState({ messageId: null, loading: false, errorCode: null, errorMessage: null, detail: null });

    if (!open || !teamId || !callerSessionId) {
      commitState({
        ...empty,
        snapshotLoadToken: empty.snapshotLoadToken + 1,
        liveQueueLoadToken: empty.liveQueueLoadToken + 1,
      });
      setLoadingMore(false);
      setErrorCode(null);
      setErrorMessage(null);
      return;
    }

    if (!enabled) {
      commitState({
        ...empty,
        resetReason: 'feature_disabled',
        snapshotLoadToken: empty.snapshotLoadToken + 1,
        liveQueueLoadToken: empty.liveQueueLoadToken + 1,
      });
      setLoadingMore(false);
      setErrorCode('PEER_COLLAB_DISABLED');
      setErrorMessage('Peer collaboration disabled');
      return;
    }

    void loadSnapshotInternal(empty);
  }, [
    accountScopeId,
    callerRole,
    callerSessionId,
    channelKind,
    commitState,
    enabled,
    loadSnapshotInternal,
    open,
    ownerVersion,
    teamId,
  ]);

  useEffect(() => {
    if (!open || !enabled || !teamId || !callerSessionId) return undefined;
    const api = window.electronAPI?.orcaPeerCollab;
    if (!api?.onBoardChanged) return undefined;
    const ownerGen = ownerVersion;
    const scopeKey = buildScopeKey({
      ownerGen,
      accountScopeId,
      teamId,
      callerSessionId,
      callerRole,
      channelKind,
    });

    return api.onBoardChanged((event, ownerStamp) => {
      if (
        !mountedRef.current
        || !isDataOwnerGenerationCurrent(ownerGen)
        || !isDataOwnerPushCurrent(ownerStamp)
        || activeScopeKeyRef.current !== scopeKey
      ) {
        return;
      }
      if (event.teamId !== null && event.teamId !== teamId) return;
      if (stateRef.current.loadingSnapshot) {
        if (event.kind === 'disabled') {
          applyGuardedFailure(
            scopeKey,
            ownerGen,
            stateRef.current.snapshotLoadToken,
            'PEER_COLLAB_DISABLED',
            'Peer collaboration disabled',
          );
          return;
        }
        if (event.kind === 'enabled' || event.kind === 'team_reset') {
          void loadSnapshotInternal();
          return;
        }
        if (event.kind === 'queue_changed') {
          liveQueueDirtyRef.current = true;
          liveQueueDirtyNeedsReviewsRef.current = true;
          return;
        }
        deltaDirtyRef.current = true;
        return;
      }
      const action = decideBoardEventAction(stateRef.current, event);
      if (action === 'ignore') return;
      if (action === 'clear_disabled') {
        applyGuardedFailure(
          scopeKey,
          ownerGen,
          stateRef.current.snapshotLoadToken,
          'PEER_COLLAB_DISABLED',
          'Peer collaboration disabled',
        );
        return;
      }
      if (action === 'reload_snapshot') {
        void loadSnapshotInternal();
        return;
      }
      if (action === 'refresh_live_queue') {
        scheduleLiveQueueRefresh(true);
        return;
      }
      if (action === 'sync_delta') {
        scheduleDeltaSync();
      }
    });
  }, [
    accountScopeId,
    applyGuardedFailure,
    callerRole,
    callerSessionId,
    channelKind,
    enabled,
    loadSnapshotInternal,
    open,
    ownerVersion,
    scheduleDeltaSync,
    scheduleLiveQueueRefresh,
    teamId,
  ]);

  const reload = useCallback(async () => {
    await loadSnapshotInternal();
  }, [loadSnapshotInternal]);

  return {
    state: boardState,
    pendingReviews,
    loadingMore,
    errorCode,
    errorMessage,
    detailState,
    readCounts: readCountsRef.current,
    reload,
    loadMoreHistory,
    loadMessageDetail,
    clearMessageDetail,
  };
}
