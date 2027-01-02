// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HistoryViewController,
  projectHistoryView,
  type HistoryMessageSource,
  type HistoryViewPage,
} from '@cindy/maker-shared/message-window';

import type { RendererMemorySample, WindowMemorySampleApi } from '../../../shared/rendererMemorySample';
import {
  collectRendererMemorySample,
  installRendererMemorySampleResponder,
  resetRendererMemorySampleFailureStateForTests,
} from '../rendererMemorySample';
import {
  countHistoryViewSnapshotItems,
  getRemoteHistoryView,
  makerChatStore,
  type HistoryChatMessage,
} from '../makerChatStore';

const originalElectronApi = window.electronAPI;

afterEach(() => {
  makerChatStore.leaveView('s1');
  makerChatStore.purgeSession('s1');
  makerChatStore.leaveView('s-hist');
  makerChatStore.purgeSession('s-hist');
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    writable: true,
    value: originalElectronApi,
  });
  resetRendererMemorySampleFailureStateForTests();
  document.body.innerHTML = '';
});

function makeHistoryRow(
  id: string,
  role: 'user' | 'assistant' | 'thinking',
  content: string,
  createdAt: string,
): HistoryChatMessage {
  return {
    id,
    clientId: `c-${id}`,
    role,
    content,
    createdAt,
  };
}

describe('rendererMemorySample', () => {
  it('collects preload heap/Blink memory, DOM node count, and makerChatStore counters', () => {
    const div = document.createElement('div');
    div.appendChild(document.createElement('span'));
    document.body.appendChild(div);

    const api: WindowMemorySampleApi = {
      onRequest: vi.fn(() => () => {}),
      answer: vi.fn(),
      readProcessMemory: () => ({
        heapUsedKiB: 90_000,
        heapTotalKiB: 120_000,
        heapPhysicalKiB: 110_000,
        v8MallocKiB: 1_200,
        blinkAllocatedKiB: 18_000,
        blinkTotalKiB: 24_000,
      }),
    };

    const sample = collectRendererMemorySample({
      api,
      readStoreStats: () => ({
        sessions: 12,
        activeSessions: 1,
        historyViews: 2,
        historyItems: 145,
        messages: 320,
        messageChars: 54_000,
      }),
    });

    expect(sample).toEqual({
      heapUsedKiB: 90_000,
      heapTotalKiB: 120_000,
      heapPhysicalKiB: 110_000,
      v8MallocKiB: 1_200,
      blinkAllocatedKiB: 18_000,
      blinkTotalKiB: 24_000,
      domNodes: document.getElementsByTagName('*').length,
      sessions: 12,
      activeSessions: 1,
      historyViews: 2,
      historyItems: 145,
      messages: 320,
      messageChars: 54_000,
    });
  });

  it('falls back to performance.memory when preload heap stats are unavailable and answers requests cleanly', () => {
    const listeners: Array<(requestId: string) => void> = [];
    const unsubscribe = vi.fn(() => {
      listeners.length = 0;
    });
    const answers: Array<{ requestId: string; sample: RendererMemorySample }> = [];
    const api: WindowMemorySampleApi = {
      onRequest: (listener) => {
        listeners.push(listener);
        return unsubscribe;
      },
      answer: (requestId, sample) => {
        answers.push({ requestId, sample });
      },
      readProcessMemory: () => ({ blinkAllocatedKiB: 4_096 }),
    };

    makerChatStore.enterView('s1');
    makerChatStore.insertSystemCard('s1', 'help', { body: 'hello world' });
    const dispose = installRendererMemorySampleResponder({
      api,
      readPerformanceMemory: () => ({
        usedJSHeapSize: 64 * 1024 * 1024,
        totalJSHeapSize: 96 * 1024 * 1024,
      }),
    });

    listeners[0]?.('mem-1');
    expect(answers).toHaveLength(1);
    expect(answers[0].requestId).toBe('mem-1');
    expect(answers[0].sample).toMatchObject({
      heapUsedKiB: 65_536,
      heapTotalKiB: 98_304,
      blinkAllocatedKiB: 4_096,
      sessions: 1,
      activeSessions: 1,
      messages: 1,
    });
    expect(answers[0].sample.messageChars).toBeGreaterThan(0);

    dispose();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('counts history view items, expanded work details, earlier windows, and retained fallback snapshots', async () => {
    const earlierRows = [
      makeHistoryRow('e1', 'user', 'earlier question', '2026-09-28T00:00:01.000Z'),
      makeHistoryRow('e2', 'assistant', 'earlier answer', '2026-09-28T00:00:02.000Z'),
    ];
    const workThoughtA = makeHistoryRow('w1', 'thinking', 'step one', '2026-09-28T00:01:01.000Z');
    const workThoughtB = makeHistoryRow('w2', 'thinking', 'step two', '2026-09-28T00:01:02.000Z');
    const latestRows = [
      makeHistoryRow('m1', 'user', 'latest question', '2026-09-28T00:01:00.000Z'),
      workThoughtA,
      workThoughtB,
      makeHistoryRow('m2', 'assistant', 'latest answer', '2026-09-28T00:01:03.000Z'),
    ];
    const latestItems = projectHistoryView(latestRows, false);
    const earlierItems = projectHistoryView(earlierRows, false);

    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: {
        maker: {
          getPendingInteractions: vi.fn(async () => []),
          input: {
            getProjection: vi.fn(async () => ({
              sessionId: 's-hist',
              pendingQueue: [],
              steeringQueueClientIds: [],
              queuePaused: false,
              queueExpanded: false,
              queueInteractionLocks: [],
              queueEditLocks: [],
              queueAbortPending: false,
              error: null,
              recovery: null,
              errorRetryText: null,
              credentialSwitchWait: null,
            })),
          },
        },
        localDb: {
          sessions: {
            get: vi.fn(async () => ({ id: 's-hist', agentKind: 'claude' })),
          },
          messages: {
            historyView: vi.fn(async () => ({
              version: 1,
              items: latestItems,
              hasMore: true,
              nextCursor: 'cursor-1',
            })),
            workDetails: vi.fn(async () => ({
              version: 1,
              messages: [workThoughtA, workThoughtB],
              hasMore: false,
              nextCursor: null,
            })),
          },
        },
      },
    });

    makerChatStore.enterView('s-hist');
    makerChatStore.ensureInitialMessages('s-hist');
    await vi.waitFor(() => {
      const view = getRemoteHistoryView('s-hist');
      expect(view?.getSnapshot().ready).toBe(true);
    });

    const liveView = getRemoteHistoryView('s-hist')!;
    const workItem = liveView.getSnapshot().items.find((item) => item.type === 'work');
    if (!workItem || workItem.type !== 'work') {
      throw new Error('Expected a work summary item in history view');
    }
    liveView.setExpanded(workItem.key, true);
    await liveView.loadDetails(workItem.summary);
    expect(liveView.getSnapshot().details.get(workItem.key)?.messages).toHaveLength(2);

    const beforeEarlier = makerChatStore.getMemoryStats();
    expect(beforeEarlier.historyViews).toBe(1);
    expect(beforeEarlier.historyItems).toBe(5);

    liveView.setActive(false);
    liveView.applyPrefetchedSnapshot({
      ...liveView.getSnapshot(),
      ready: true,
      hasMore: true,
      nextCursor: 'cursor-1',
      earlier: {
        windows: [{ items: earlierItems, hasMore: true, nextCursor: 'cursor-0' }],
        loading: false,
      },
    });
    expect(liveView.getSnapshot().earlier?.windows).toHaveLength(1);
    expect(makerChatStore.getMemoryStats().historyItems).toBe(7);

    let failNextRefresh = false;
    const retainedController = new HistoryViewController<HistoryMessageSource>({
      retainOnFallback: true,
      page: async (): Promise<HistoryViewPage<HistoryMessageSource>> => {
        if (failNextRefresh) throw new Error('[CHANNEL_NOT_ALLOWED] History view is unavailable');
        return { version: 1, items: latestItems, hasMore: true, nextCursor: 'cursor-1' };
      },
      details: async () => ({
        version: 1,
        messages: [workThoughtA, workThoughtB],
        hasMore: false,
        nextCursor: null,
      }),
      expanded: async () => undefined,
    });
    await retainedController.restoreCachedView(async () => ({
      ...retainedController.getSnapshot(),
      items: latestItems,
      details: new Map([[workItem.key, {
        messages: [workThoughtA, workThoughtB],
        revision: workItem.summary.revision,
        lastMessageId: workThoughtB.id,
        loading: false,
        complete: true,
        error: null,
      }]]),
      ready: true,
      hasMore: true,
      nextCursor: 'cursor-1',
      earlier: {
        windows: [{ items: earlierItems, hasMore: true, nextCursor: 'cursor-0' }],
        loading: false,
      },
    }));
    failNextRefresh = true;
    await retainedController.refresh();
    const fallbackSnapshot = retainedController.getSnapshot();
    expect(fallbackSnapshot.ready).toBe(false);
    expect(fallbackSnapshot.items).toHaveLength(0);
    expect(fallbackSnapshot.retained).toBeDefined();
    expect(countHistoryViewSnapshotItems(fallbackSnapshot)).toBe(7);
    retainedController.setActive(false);
  });

  it('logs phase failures once per failure transition and recovers after success', () => {
    const warn = vi.fn();
    let failDom = true;
    const deps = {
      api: {
        onRequest: vi.fn(() => () => {}),
        answer: vi.fn(),
        readProcessMemory: () => ({ heapUsedKiB: 100, heapTotalKiB: 200 }),
      },
      readDomNodes: () => {
        if (failDom) throw new Error('dom unavailable');
        return 10;
      },
      readStoreStats: () => ({
        sessions: 0,
        activeSessions: 0,
        historyViews: 0,
        historyItems: 0,
        messages: 0,
        messageChars: 0,
      }),
      log: { warn },
    };

    expect(collectRendererMemorySample(deps).domNodes).toBeUndefined();
    expect(collectRendererMemorySample(deps).domNodes).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('renderer memory sample phase failed', {
      phase: 'domNodes',
      error: 'dom unavailable',
    });

    failDom = false;
    expect(collectRendererMemorySample(deps).domNodes).toBe(10);
    failDom = true;
    expect(collectRendererMemorySample(deps).domNodes).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
