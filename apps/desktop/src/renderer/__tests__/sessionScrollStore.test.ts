import { afterEach, describe, expect, it } from 'vitest';

import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '../contexts/dataOwnerGeneration';
import {
  clearRenderWindowFloor,
  clearSessionScroll,
  markSessionAutomaticHistoryLoadCompleted,
  MAX_SESSION_SCROLL_ENTRIES,
  readSessionScroll,
  resetSessionAutomaticHistoryLoadCompletion,
  resetSessionScrollToLatest,
  restoreSessionAutomaticHistoryLoadAttempts,
  saveSessionScroll,
  shouldRestoreSessionScrollSnapshot,
  subscribeSessionScrollInvalidation,
  updateRenderWindowFloor,
  type SessionScrollSnapshot,
} from '../lib/sessionScrollStore';
import {
  decideAutoFillAction,
  decideUserIntentFillAction,
  MAX_AUTO_LOAD_ATTEMPTS,
} from '../components/chat/viewportFillDetect';
import {
  NAV_RAIL_BACKFILL_MAX_ROUNDS,
  shouldBackfillForNavRail,
} from '../components/chat/messageNavRailModel';

const SESSION_A = 'worker-a';
const SESSION_B = 'worker-b';

const bottomSnapshot: SessionScrollSnapshot = {
  windowAnchorKey: null,
  viewportTopKey: 'message-tail',
  offset: 0,
  isNearBottom: true,
};

afterEach(() => {
  clearSessionScroll(SESSION_A);
  clearSessionScroll(SESSION_B);
});

describe('session automatic history load memory', () => {
  it('keeps a completed auto-fill run exhausted across an A → B → A remount', () => {
    saveSessionScroll(SESSION_A, bottomSnapshot);

    const firstMountAttempts = restoreSessionAutomaticHistoryLoadAttempts(
      SESSION_A,
      MAX_AUTO_LOAD_ATTEMPTS,
    );
    expect(firstMountAttempts).toBe(0);
    expect(
      decideAutoFillAction({
        scrollHeight: 600,
        clientHeight: 600,
        windowAtTop: true,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: firstMountAttempts,
      }),
    ).toBe('load-from-db');

    markSessionAutomaticHistoryLoadCompleted(SESSION_A);

    saveSessionScroll(SESSION_A, bottomSnapshot);

    expect(restoreSessionAutomaticHistoryLoadAttempts(SESSION_B, MAX_AUTO_LOAD_ATTEMPTS)).toBe(0);

    const remountAttempts = restoreSessionAutomaticHistoryLoadAttempts(
      SESSION_A,
      MAX_AUTO_LOAD_ATTEMPTS,
    );
    expect(remountAttempts).toBe(MAX_AUTO_LOAD_ATTEMPTS);
    expect(
      decideAutoFillAction({
        scrollHeight: 600,
        clientHeight: 600,
        windowAtTop: true,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: remountAttempts,
      }),
    ).toBe('none');

    const remountNavRailRounds = restoreSessionAutomaticHistoryLoadAttempts(
      SESSION_A,
      NAV_RAIL_BACKFILL_MAX_ROUNDS,
    );
    expect(remountNavRailRounds).toBe(NAV_RAIL_BACKFILL_MAX_ROUNDS);
    expect(
      shouldBackfillForNavRail({
        entryCount: 1,
        hasMoreMessages: true,
        isLoadingMore: false,
        rounds: remountNavRailRounds,
      }),
    ).toBe(false);

    expect(
      decideUserIntentFillAction({
        scrollHeight: 600,
        clientHeight: 600,
        scrollTop: 0,
        windowAtTop: true,
        hasMoreMessages: true,
        isLoadingMore: false,
      }),
    ).toBe('load-from-db');

    expect(readSessionScroll(SESSION_A)).toEqual(bottomSnapshot);
  });

  it('restores the automatic budget when the cached message window is discarded', () => {
    saveSessionScroll(SESSION_A, bottomSnapshot);
    markSessionAutomaticHistoryLoadCompleted(SESSION_A);

    resetSessionAutomaticHistoryLoadCompletion(SESSION_A);

    expect(readSessionScroll(SESSION_A)).toEqual(bottomSnapshot);
    expect(restoreSessionAutomaticHistoryLoadAttempts(SESSION_A, MAX_AUTO_LOAD_ATTEMPTS)).toBe(0);
  });

  it('clears the automatic load marker together with the session view memory', () => {
    markSessionAutomaticHistoryLoadCompleted(SESSION_A);
    clearSessionScroll(SESSION_A);

    expect(readSessionScroll(SESSION_A)).toBeUndefined();
    expect(restoreSessionAutomaticHistoryLoadAttempts(SESSION_A, MAX_AUTO_LOAD_ATTEMPTS)).toBe(0);
  });

  it('resets a non-bottom scroll snapshot to latest while preserving active floors and auto-fill memory', () => {
    saveSessionScroll(SESSION_A, {
      windowAnchorKey: 'msg-old',
      viewportTopKey: 'msg-old',
      offset: 80,
      isNearBottom: false,
      anchoredForwardCount: 15,
    });
    updateRenderWindowFloor(SESSION_A, 'floor-1', 'pane-1');
    markSessionAutomaticHistoryLoadCompleted(SESSION_A);

    resetSessionScrollToLatest(SESSION_A);

    expect(readSessionScroll(SESSION_A)).toEqual({
      windowAnchorKey: null,
      viewportTopKey: '',
      offset: 0,
      isNearBottom: true,
      windowFloorClientId: 'floor-1',
      renderFloorsByView: { 'pane-1': 'floor-1' },
    });
    expect(restoreSessionAutomaticHistoryLoadAttempts(SESSION_A, MAX_AUTO_LOAD_ATTEMPTS)).toBe(
      MAX_AUTO_LOAD_ATTEMPTS,
    );

    clearSessionScroll(SESSION_A);
    saveSessionScroll(SESSION_A, {
      windowAnchorKey: 'msg-old',
      viewportTopKey: 'msg-old',
      offset: 40,
      isNearBottom: false,
    });
    markSessionAutomaticHistoryLoadCompleted(SESSION_A);

    resetSessionScrollToLatest(SESSION_A);
    expect(readSessionScroll(SESSION_A)).toBeUndefined();
    expect(restoreSessionAutomaticHistoryLoadAttempts(SESSION_A, MAX_AUTO_LOAD_ATTEMPTS)).toBe(
      MAX_AUTO_LOAD_ATTEMPTS,
    );
  });

  it('invalidates saved reading position restore once newer messages arrive at the tail', () => {
    const historySnapshot: SessionScrollSnapshot = {
      windowAnchorKey: null,
      viewportTopKey: 'msg-old',
      offset: 40,
      isNearBottom: false,
      readingTail: { clientId: 'msg-10' },
    };
    saveSessionScroll(SESSION_A, { ...historySnapshot, readingTail: { clientId: 'msg-10', hasEarlier: () => true } });
    expect(readSessionScroll(SESSION_A)?.readingTail).toEqual(historySnapshot.readingTail);
    expect(shouldRestoreSessionScrollSnapshot(historySnapshot, { clientId: 'msg-10' })).toBe(true);
    expect(shouldRestoreSessionScrollSnapshot(historySnapshot, undefined)).toBe(true);
    expect(shouldRestoreSessionScrollSnapshot(historySnapshot, { clientId: 'msg-11' })).toBe(false);
    expect(shouldRestoreSessionScrollSnapshot(bottomSnapshot, { clientId: 'msg-10' })).toBe(false);
    expect(shouldRestoreSessionScrollSnapshot({ ...historySnapshot, readingTail: undefined }, { clientId: 'msg-11' })).toBe(true);
  });

  it('bounds inactive scroll snapshots with LRU eviction while preserving mounted views', () => {
    const pinnedFloor = 'pinned-floor-session';
    const pinnedWriter = 'pinned-writer-session';
    const hotSession = 'hot-session';
    const unsubscribeWriter = subscribeSessionScrollInvalidation(pinnedWriter, () => undefined);
    const createdKeys = [pinnedFloor, pinnedWriter, hotSession];

    try {
      saveSessionScroll(pinnedFloor, { ...bottomSnapshot, itemHeights: { width: 600, byKey: { a: 42 } } });
      updateRenderWindowFloor(pinnedFloor, 'floor-pinned', 'pane-pinned');
      saveSessionScroll(pinnedWriter, { ...bottomSnapshot, itemHeights: { width: 600, byKey: { b: 44 } } });
      saveSessionScroll(hotSession, { ...bottomSnapshot, itemHeights: { width: 600, byKey: { c: 46 } } });

      for (let index = 0; index < MAX_SESSION_SCROLL_ENTRIES + 20; index += 1) {
        const key = `scroll-lru-${index}`;
        createdKeys.push(key);
        if (index === 5) {
          expect(readSessionScroll(hotSession)?.itemHeights?.byKey.c).toBe(46);
        }
        saveSessionScroll(key, {
          ...bottomSnapshot,
          viewportTopKey: `top-${index}`,
          itemHeights: { width: 600, byKey: { [`k-${index}`]: 40 } },
        });
      }

      expect(readSessionScroll(pinnedFloor)?.renderFloorsByView).toEqual({ 'pane-pinned': 'floor-pinned' });
      expect(readSessionScroll(pinnedWriter)?.itemHeights?.byKey.b).toBe(44);
      expect(readSessionScroll('scroll-lru-0')).toBeUndefined();
      expect(readSessionScroll(`scroll-lru-${MAX_SESSION_SCROLL_ENTRIES + 19}`)?.viewportTopKey).toBe(
        `top-${MAX_SESSION_SCROLL_ENTRIES + 19}`,
      );
    } finally {
      clearRenderWindowFloor(pinnedFloor, 'pane-pinned');
      unsubscribeWriter();
      for (const key of createdKeys) clearSessionScroll(key);
    }
  });

  it('clears stored scroll snapshots and auto-load markers when the data owner changes', () => {
    try {
      dataOwnerTesting.reset();
      setDataOwnerGeneration('owner-a', 1);
      saveSessionScroll(SESSION_A, {
        ...bottomSnapshot,
        isNearBottom: false,
        itemHeights: { width: 640, byKey: { m1: 80 } },
      });
      markSessionAutomaticHistoryLoadCompleted(SESSION_A);
      expect(readSessionScroll(SESSION_A)?.itemHeights?.byKey.m1).toBe(80);
      expect(restoreSessionAutomaticHistoryLoadAttempts(SESSION_A, MAX_AUTO_LOAD_ATTEMPTS)).toBe(
        MAX_AUTO_LOAD_ATTEMPTS,
      );

      setDataOwnerGeneration('owner-b', 2);
      expect(readSessionScroll(SESSION_A)).toBeUndefined();
      expect(restoreSessionAutomaticHistoryLoadAttempts(SESSION_A, MAX_AUTO_LOAD_ATTEMPTS)).toBe(0);

      saveSessionScroll(SESSION_B, bottomSnapshot);
      expect(readSessionScroll(SESSION_B)).toEqual(bottomSnapshot);
      setDataOwnerGeneration(null, 3);
      expect(readSessionScroll(SESSION_B)).toBeUndefined();
    } finally {
      dataOwnerTesting.reset();
      clearSessionScroll(SESSION_A);
      clearSessionScroll(SESSION_B);
    }
  });
});
