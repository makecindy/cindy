import { describe, it, expect } from 'vitest';
import {
  buildRenderItems,
  groupWorkRuns,
  snapRenderWindowStartIdx,
  resolveSavedViewportKey,
  resolveRestoredRenderWindow,
  restoreClientIdFromKey,
  restoreClientIdForItem,
  viewportRestoreNeedsMoreContent,
  resolveAnchoredWindowItemCount,
  resolveDefaultWindowStartIdx,
  shouldBoostDefaultWindow,
  clampTailWindowStartByBudget,
  estimateRenderItemMountCost,
  toolMediaImageItemId,
  RENDER_WINDOW_INITIAL_ITEMS,
  RENDER_WINDOW_FIRST_PAINT_ITEMS,
  RENDER_WINDOW_FIRST_PAINT_BUDGET,
} from '../components/chat/MessageStream';
import {
  decideAutoFillAction,
  shouldAutoExpandRenderWindow,
  shouldAutoLoadMoreHistory,
} from '../components/chat/viewportFillDetect';
import type { ToolMediaItem } from '../components/chat/AgentActionRow';
import type { ChatMessage } from '@/lib/makerChatStore';

const DEFAULT_PERF_BUDGET_MS = 100;
const LOCAL_BASELINE_50K_MS = 13;
const BASELINE_REGRESSION_FACTOR = 1.2;

type VitestWorkerState = {
  config?: {
    testNamePattern?: RegExp | string;
  };
};

function is50kStressFocused(): boolean {
  const worker = (globalThis as typeof globalThis & { __vitest_worker__?: VitestWorkerState })
    .__vitest_worker__;
  return String(worker?.config?.testNamePattern ?? '').includes('50k');
}

const RUN_50K_STRESS = is50kStressFocused();

const mkUser = (id: string, content = '...'): ChatMessage => ({
  clientId: id,
  role: 'user',
  content,
});

const mkAssistant = (id: string, content = 'ok'): ChatMessage => ({
  clientId: id,
  role: 'assistant',
  content,
});

const mkTool = (id: string, toolName = 'Bash', toolInput: unknown = { command: 'ls' }): ChatMessage => ({
  clientId: id,
  role: 'tool_use',
  content: '',
  toolUseId: `tu-${id}`,
  toolName,
  toolInput,
});

const mkResult = (id: string, toolUseId: string, content = 'ok'): ChatMessage => ({
  clientId: id,
  role: 'tool_result',
  content,
  toolUseId,
});

const mkAskUser = (id: string): ChatMessage => ({
  clientId: id,
  role: 'ask_user',
  content: '',
});

function buildRealisticSession(approxMessageCount: number): ChatMessage[] {
  const msgs: ChatMessage[] = [];
  let id = 0;
  const next = () => `m${id++}`;

  while (msgs.length < approxMessageCount) {
    msgs.push(mkUser(next(), 'user turn'));
    msgs.push(mkAssistant(next(), 'thinking text'));
    const k = 5 + (msgs.length % 4);
    for (let i = 0; i < k && msgs.length < approxMessageCount; i++) {
      const tuId = next();
      msgs.push(mkTool(tuId, i % 2 === 0 ? 'Bash' : 'Read'));
      msgs.push(mkResult(next(), `tu-${tuId}`, 'tool output'));
    }
    if (msgs.length < approxMessageCount) {
      msgs.push(mkAssistant(next(), 'turn closing text'));
    }
  }
  return msgs;
}

describe('Scenario 1 — buildRenderItems perf bounds', () => {

  function median(times: number[]): number {
    const sorted = [...times].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  }

  function benchmark(messageCount: number, runs = 5, warmupRuns = 3): number {
    const messages = buildRealisticSession(messageCount);
    const times: number[] = [];
    for (let i = 0; i < warmupRuns; i++) {
      buildRenderItems(messages);
    }
    for (let i = 0; i < runs; i++) {
      const t0 = performance.now();
      buildRenderItems(messages);
      times.push(performance.now() - t0);
    }
    return median(times);
  }

  it('N=100: typical short session, median < 5ms (loose: 100ms)', () => {
    const median = benchmark(100);
    console.log(`[perf] buildRenderItems N=100: median=${median.toFixed(2)}ms`);
    expect(median).toBeLessThan(DEFAULT_PERF_BUDGET_MS);
  });

  it('N=500: medium session, median < 20ms (loose: 100ms)', () => {
    const median = benchmark(500);
    console.log(`[perf] buildRenderItems N=500: median=${median.toFixed(2)}ms`);
    expect(median).toBeLessThan(DEFAULT_PERF_BUDGET_MS);
  });

  it('N=1000: large session (commit ffff3603 baseline), median < 50ms (loose: 100ms)', () => {
    const median = benchmark(1000);
    console.log(`[perf] buildRenderItems N=1000: median=${median.toFixed(2)}ms`);
    expect(median).toBeLessThan(DEFAULT_PERF_BUDGET_MS);
  });

  it('N=2000: stress session, median < 100ms', () => {
    const median = benchmark(2000);
    console.log(`[perf] buildRenderItems N=2000: median=${median.toFixed(2)}ms`);
    expect(median).toBeLessThan(DEFAULT_PERF_BUDGET_MS);
  });

  it('N=5000: default stress session, median < 100ms', () => {
    const median = benchmark(5000, 9, 5);
    console.log(`[perf] buildRenderItems N=5000: median=${median.toFixed(2)}ms`);
    expect(median).toBeLessThan(DEFAULT_PERF_BUDGET_MS);
  });

  (RUN_50K_STRESS ? it : it.skip)('50k stress: local baseline median <= baseline * 1.2', () => {
    const median = benchmark(50_000, 5);
    console.log(`[perf] buildRenderItems N=50000: median=${median.toFixed(2)}ms baseline=${LOCAL_BASELINE_50K_MS}ms`);
    expect(median).toBeLessThanOrEqual(LOCAL_BASELINE_50K_MS * BASELINE_REGRESSION_FACTOR);
  });
});

describe('Scenario 2 — U1 short session full two-stage trace (build → decide)', () => {

  function buildShortFoldedSession(toolCallCount: number): ChatMessage[] {
    const msgs: ChatMessage[] = [mkAssistant('a0', 'starting tools')];
    for (let i = 0; i < toolCallCount; i++) {
      const tuId = `t${i}`;
      msgs.push(mkTool(tuId, 'Bash'));
      msgs.push(mkResult(`r${i}`, `tu-${tuId}`));
    }
    return msgs;
  }

  it('50 tool calls in one consecutive run fold into a SINGLE tool_segment item', () => {
    const messages = buildShortFoldedSession(50);
    const { items } = buildRenderItems(messages);
    expect(items.length).toBe(2);
    expect(items[0].type).toBe('message');
    expect(items[1].type).toBe('tool_segment');
    if (items[1].type === 'tool_segment') {
      expect(items[1].toolCalls.length).toBe(50);
    }
  });

  it('full trace: build → windowAtTop math → decideAutoFillAction returns load-from-db when stuck', () => {
    const messages = buildShortFoldedSession(50);
    const { items: allRenderItems } = buildRenderItems(messages);
    const visibleRenderItems = allRenderItems.slice(
      Math.max(0, allRenderItems.length - RENDER_WINDOW_INITIAL_ITEMS),
    );
    const windowAtTop = visibleRenderItems.length === allRenderItems.length;
    expect(windowAtTop).toBe(true);

    const action = decideAutoFillAction({
      scrollHeight: 1354,
      clientHeight: 1354,
      windowAtTop,
      hasMoreMessages: true,
      isLoadingMore: false,
      attemptCount: 0,
    });
    expect(action).toBe('load-from-db');
  });

  it('after DB load adds N more messages, allRenderItems grows → windowAtTop=false → expand-window fires', () => {
    const oldMessages = buildShortFoldedSession(50);
    const olderMessages = buildShortFoldedSession(50).map((m, i) => ({
      ...m,
      clientId: `older-${i}`,
      toolUseId: m.toolUseId ? `tu-older-${i}` : undefined,
    }));
    const merged = [...olderMessages, ...oldMessages];

    const { items: allRenderItems } = buildRenderItems(merged);
    expect(allRenderItems.length).toBe(4);

    const oldFirstSeg = allRenderItems[2];
    expect(oldFirstSeg.type).toBe('message');
    const visibleRenderItems = allRenderItems.slice(
      allRenderItems.findIndex((it) => it.key === oldFirstSeg.key),
    );
    const windowAtTop = visibleRenderItems.length === allRenderItems.length;
    expect(windowAtTop).toBe(false);

    const action = decideAutoFillAction({
      scrollHeight: 1354,
      clientHeight: 1354,
      windowAtTop,
      hasMoreMessages: true,
      isLoadingMore: false,
      attemptCount: 1,
    });
    expect(action).toBe('expand-window');
  });
});

describe('Scenario 2b — render-window start snaps to user turn boundary', () => {
  it('includes the preceding user message when the default 80-item window would start at a task card', () => {
    const messages: ChatMessage[] = [
      mkUser('u-before', 'before'),
      mkAssistant('a-before', 'before answer'),
      mkUser('u-task', 'fix the task card'),
      mkTool('task-1', 'Task', { description: 'fix the task card' }),
      mkAssistant('a-task', 'done'),
    ];
    for (let i = 0; i < 39; i++) {
      messages.push(mkUser(`u-tail-${i}`, `tail ${i}`));
      messages.push(mkAssistant(`a-tail-${i}`, `tail answer ${i}`));
    }

    const allRenderItems = groupWorkRuns(buildRenderItems(messages).items, false);
    const rawStartIdx = Math.max(0, allRenderItems.length - RENDER_WINDOW_INITIAL_ITEMS);

    expect(allRenderItems[rawStartIdx]?.type).toBe('agent_task');

    const snappedStartIdx = snapRenderWindowStartIdx(allRenderItems, rawStartIdx);
    const firstVisible = allRenderItems[snappedStartIdx];

    expect(firstVisible?.type).toBe('message');
    if (firstVisible?.type === 'message') {
      expect(firstVisible.message.role).toBe('user');
      expect(firstVisible.message.clientId).toBe('u-task');
    }
    expect(allRenderItems[snappedStartIdx + 1]?.type).toBe('agent_task');
  });
});

describe('Scenario 3 — U2 tail integration (mixed dropped types + valid msg)', () => {
  function buildResumeTailScenario(): ChatMessage[] {
    return [
      mkUser('u0', 'first user turn'),
      mkAssistant('a0'),
      mkTool('t0', 'Bash'),
      mkResult('r0', 'tu-t0'),
      mkAssistant('a1', 'closing'),
      mkResult('orphan1', 'tu-does-not-exist-1'),
      mkResult('orphan2', 'tu-does-not-exist-2'),
      mkResult('orphan3', 'tu-does-not-exist-3'),
      mkAskUser('ask-1'),
      mkAskUser('ask-2'),
      mkTool('aq1', 'AskUserQuestion'),
      mkResult('aqr1', 'tu-aq1'),
      mkTool('ep1', 'ExitPlanMode'),
      mkResult('epr1', 'tu-ep1'),
      mkAssistant('a-final', 'resumed reply'),
    ];
  }

  it('allRenderItems tail is the LAST valid message (not any dropped type)', () => {
    const messages = buildResumeTailScenario();
    const { items: allRenderItems } = buildRenderItems(messages);
    const tail = allRenderItems.at(-1);
    expect(tail).toBeDefined();
    expect(tail?.type).toBe('message');
    if (tail?.type === 'message') {
      expect(tail.message.clientId).toBe('a-final');
      expect(tail.message.role).toBe('assistant');
    }
  });

  it('all dropped types are absorbed in Pass 2 — allRenderItems.length < messages.length', () => {
    const messages = buildResumeTailScenario();
    const { items: allRenderItems } = buildRenderItems(messages);
    expect(allRenderItems.length).toBeLessThan(messages.length);
  });

  it('default window slice(-INITIAL_ITEMS) is non-empty (U2 死锁不可能复现)', () => {
    const messages = buildResumeTailScenario();
    const { items: allRenderItems } = buildRenderItems(messages);
    const visibleRenderItems = allRenderItems.slice(
      Math.max(0, allRenderItems.length - RENDER_WINDOW_INITIAL_ITEMS),
    );
    expect(visibleRenderItems.length).toBeGreaterThan(0);
    expect(visibleRenderItems.at(-1)?.type).toBe('message');
  });

  it('with all-dropped tail, decideAutoFillAction never returns "none" due to empty items', () => {
    const messages = buildResumeTailScenario();
    const { items: allRenderItems } = buildRenderItems(messages);
    const visibleRenderItems = allRenderItems.slice(
      Math.max(0, allRenderItems.length - RENDER_WINDOW_INITIAL_ITEMS),
    );
    const windowAtTop = visibleRenderItems.length === allRenderItems.length;

    const action = decideAutoFillAction({
      scrollHeight: 1354,
      clientHeight: 1354,
      windowAtTop,
      hasMoreMessages: true,
      isLoadingMore: false,
      attemptCount: 0,
    });
    expect(action).not.toBe('none');
  });

  it('extreme: tail of 50 orphan + ask_user — allRenderItems tail still valid', () => {
    const valid: ChatMessage[] = [mkUser('u0'), mkAssistant('a0', 'valid content')];
    const droppedTail: ChatMessage[] = [];
    for (let i = 0; i < 25; i++) {
      droppedTail.push(mkResult(`orphan${i}`, `tu-nonexistent-${i}`));
      droppedTail.push(mkAskUser(`ask${i}`));
    }
    const messages = [...valid, ...droppedTail];

    const { items: allRenderItems } = buildRenderItems(messages);
    expect(allRenderItems.length).toBe(2);
    const tail = allRenderItems.at(-1);
    expect(tail?.type).toBe('message');
    if (tail?.type === 'message') {
      expect(tail.message.clientId).toBe('a0');
    }

    const visibleRenderItems = allRenderItems.slice(
      Math.max(0, allRenderItems.length - RENDER_WINDOW_INITIAL_ITEMS),
    );
    expect(visibleRenderItems.length).toBe(2);
    expect(
      shouldAutoLoadMoreHistory({
        scrollHeight: 1354,
        clientHeight: 1354,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: 0,
      }),
    ).toBe(true);
    expect(
      shouldAutoExpandRenderWindow({
        scrollHeight: 1354,
        clientHeight: 1354,
        windowAtTop: visibleRenderItems.length === allRenderItems.length,
      }),
    ).toBe(false);
  });
});

describe('two-phase first-paint window', () => {
  it('first-paint slice is a tail subset of the boosted INITIAL slice', () => {
    const messages: ChatMessage[] = [];
    for (let i = 0; i < 120; i++) {
      messages.push(mkUser(`u-${i}`, `q${i}`));
      messages.push(mkAssistant(`a-${i}`, `ans${i}`));
    }
    const { items } = buildRenderItems(messages, new Map());
    const allRenderItems = groupWorkRuns(items, false);
    expect(allRenderItems.length).toBeGreaterThan(RENDER_WINDOW_INITIAL_ITEMS);

    expect(RENDER_WINDOW_FIRST_PAINT_ITEMS).toBeLessThan(RENDER_WINDOW_INITIAL_ITEMS);

    const firstPaintStart = snapRenderWindowStartIdx(
      allRenderItems,
      Math.max(0, allRenderItems.length - RENDER_WINDOW_FIRST_PAINT_ITEMS),
    );
    const boostedStart = snapRenderWindowStartIdx(
      allRenderItems,
      Math.max(0, allRenderItems.length - RENDER_WINDOW_INITIAL_ITEMS),
    );
    const firstPaint = allRenderItems.slice(firstPaintStart);
    const boosted = allRenderItems.slice(boostedStart);

    expect(firstPaint.length).toBeGreaterThanOrEqual(RENDER_WINDOW_FIRST_PAINT_ITEMS);
    expect(boostedStart).toBeLessThanOrEqual(firstPaintStart);
    expect(boosted.slice(boosted.length - firstPaint.length).map((it) => it.key)).toEqual(
      firstPaint.map((it) => it.key),
    );
    expect(firstPaint[firstPaint.length - 1]?.key).toBe(
      allRenderItems[allRenderItems.length - 1]?.key,
    );
  });
});

describe('anchored bounded window includes its target', () => {
  it('adds boundary lookback distance to the desired forward count', () => {
    const startIdx = 10;
    const anchorIdx = startIdx + 24;
    expect(resolveAnchoredWindowItemCount(startIdx, anchorIdx, 15)).toBe(39);
    expect(startIdx + resolveAnchoredWindowItemCount(startIdx, anchorIdx, 15)).toBeGreaterThan(
      anchorIdx,
    );
  });

  it('does not inflate a window when snapping keeps the anchor as start', () => {
    expect(resolveAnchoredWindowItemCount(20, 20, 15)).toBe(15);
  });
});

describe('budget-clamped default window boost', () => {
  it('boosts a short session when the byte budget hid some items', () => {
    expect(
      shouldBoostDefaultWindow({
        allItemCount: 10,
        visibleItemCount: 5,
        defaultWindowItems: 15,
      }),
    ).toBe(true);
  });

  it('does not boost a genuinely complete short session', () => {
    expect(
      shouldBoostDefaultWindow({
        allItemCount: 10,
        visibleItemCount: 10,
        defaultWindowItems: 15,
      }),
    ).toBe(false);
  });

  it('does not boost after the default window already reached INITIAL', () => {
    expect(
      shouldBoostDefaultWindow({
        allItemCount: RENDER_WINDOW_INITIAL_ITEMS + 20,
        visibleItemCount: RENDER_WINDOW_INITIAL_ITEMS,
        defaultWindowItems: RENDER_WINDOW_INITIAL_ITEMS,
      }),
    ).toBe(false);
  });
});

describe('budget-clamped default window user expansion', () => {
  it('uses the actual visible start when byte budget hid early items', () => {
    expect(
      resolveDefaultWindowStartIdx({
        allItemCount: 10,
        defaultWindowItems: 15,
        visibleStartIdx: 5,
        visibleItemCount: 5,
      }),
    ).toBe(5);
  });

  it('uses the declared tail capacity when the visible window is complete', () => {
    expect(
      resolveDefaultWindowStartIdx({
        allItemCount: 100,
        defaultWindowItems: 15,
        visibleStartIdx: 85,
        visibleItemCount: 15,
      }),
    ).toBe(85);
  });
});

describe('first-paint content budget (clampTailWindowStartByBudget)', () => {
  const mkItem = (id: string, contentSize: number) => ({
    key: `message-${id}`,
    type: 'message' as const,
    message: mkAssistant(id, 'x'.repeat(contentSize)),
  });

  it('small messages never hit the budget — start index unchanged', () => {
    const items = Array.from({ length: 15 }, (_, i) => mkItem(`s-${i}`, 500));
    expect(clampTailWindowStartByBudget(items, 0)).toBe(0);
  });

  it('large messages shrink the window from the front', () => {
    const items = Array.from({ length: 15 }, (_, i) => mkItem(`l-${i}`, 12_000));
    const clamped = clampTailWindowStartByBudget(items, 0);
    expect(clamped).toBeGreaterThan(0);
    const rendered = items.length - clamped;
    const cost = items.slice(clamped).reduce((acc, it) => acc + estimateRenderItemMountCost(it), 0);
    expect(cost).toBeLessThanOrEqual(RENDER_WINDOW_FIRST_PAINT_BUDGET + 12_200);
    expect(rendered).toBeGreaterThanOrEqual(5);
    expect(rendered).toBeLessThan(8);
  });

  it('always keeps at least the last item even when a single item busts the budget', () => {
    const items = [mkItem('huge', RENDER_WINDOW_FIRST_PAINT_BUDGET * 2)];
    expect(clampTailWindowStartByBudget(items, 0)).toBe(0);
  });

  it('window tail is always the latest item', () => {
    const items = Array.from({ length: 10 }, (_, i) => mkItem(`t-${i}`, 20_000));
    const clamped = clampTailWindowStartByBudget(items, 0);
    const rendered = items.slice(clamped);
    expect(rendered[rendered.length - 1]?.key).toBe(items[items.length - 1]?.key);
  });

  it('non-message items use flat estimates and stay cheap', () => {
    const seg = {
      key: 'seg-a',
      type: 'tool_segment' as const,
      toolCalls: [mkTool('a')],
      resultMap: new Map<string, string>(),
      settledIds: new Set<string>(),
      resultTsMap: new Map<string, number>(),
    };
    expect(estimateRenderItemMountCost(seg)).toBeLessThan(1000);
  });
});

describe('restored reading position', () => {
  it('grows a short restored window when overflow still cannot accommodate the saved offset', () => {
    expect(viewportRestoreNeedsMoreContent(330, 1242, 1144, false)).toBe(true);
    expect(viewportRestoreNeedsMoreContent(330, 1600, 1144, false)).toBe(false);
    expect(viewportRestoreNeedsMoreContent(330, 1242, 1144, true)).toBe(false);
    expect(viewportRestoreNeedsMoreContent(0, 900, 1144, false)).toBe(false);
  });

  it('retains real source identifiers for synthetic cards and compound keys', () => {
    expect(restoreClientIdFromKey('genfiles-user-with-dashes')).toBe('user-with-dashes');
    expect(restoreClientIdFromKey('work-summary-tool-with-dashes')).toBe('tool-with-dashes');
    expect(restoreClientIdFromKey('subagent-media-tool-with-dashes')).toBe('tool-with-dashes');
    expect(restoreClientIdFromKey('ghostcard-tool-with-dashes')).toBe('tool-with-dashes');
    expect(restoreClientIdFromKey('fork-origin-session')).toBeUndefined();
    expect(restoreClientIdForItem({ type: 'agent_plan', key: 'plan-changing', todos: [], sourceClientIds: ['plan-source'] }))
      .toBe('plan-source');
    expect(restoreClientIdForItem({ type: 'generated_files', key: 'genfiles-user', files: [], turnStartMs: null, turnEndMs: null }))
      .toBe('user');
  });

  const items = Array.from({ length: RENDER_WINDOW_INITIAL_ITEMS + 40 }, (_, i) => ({
    key: `message-m-${i}`,
    type: 'message' as const,
    message: mkAssistant(`m-${i}`),
  }));

  it('restores an old anchor outside the tail using a bounded window', () => {
    const snapshot = { windowAnchorKey: null, viewportTopKey: items[0].key, offset: 18, isNearBottom: false };
    expect(resolveSavedViewportKey(items, snapshot)).toBe(items[0].key);
    expect(resolveAnchoredWindowItemCount(0, 0, RENDER_WINDOW_FIRST_PAINT_ITEMS))
      .toBe(RENDER_WINDOW_FIRST_PAINT_ITEMS);
    expect(resolveSavedViewportKey(items.slice(1), snapshot)).toBeNull();
  });

  it('remounts around the viewport instead of the entire previously expanded history', () => {
    const snapshot = { windowAnchorKey: items[0].key, viewportTopKey: items[70].key,
      anchoredForwardCount: 120, offset: 18, isNearBottom: false };
    const window = resolveRestoredRenderWindow(snapshot);
    const anchorIndex = items.findIndex(item => item.key === window.anchor);
    const start = snapRenderWindowStartIdx(items, anchorIndex);
    const visible = items.slice(start, start + resolveAnchoredWindowItemCount(start, anchorIndex, window.forwardItems));
    expect(window.forwardItems).toBe(RENDER_WINDOW_FIRST_PAINT_ITEMS);
    expect(visible).toContain(items[70]);
    expect(visible).not.toContain(items[0]);
    expect(visible.length).toBeLessThan(snapshot.anchoredForwardCount);
  });

  it('retains legacy window fallback and resets near-bottom snapshots to the tail', () => {
    const legacy = { windowAnchorKey: items[0].key, viewportTopKey: '',
      anchoredForwardCount: 120, offset: 18, isNearBottom: false };
    expect(resolveRestoredRenderWindow(legacy)).toEqual({ anchor: items[0].key, forwardItems: 120 });
    expect(resolveRestoredRenderWindow({ ...legacy, isNearBottom: true }))
      .toEqual({ anchor: null, forwardItems: RENDER_WINDOW_FIRST_PAINT_ITEMS });
  });

  it('prefers a saved generated-files card over its earlier source user row', () => {
    const source = { type: 'message' as const, key: 'msg-user', message: mkUser('user') };
    const card = { type: 'generated_files' as const, key: 'genfiles-user', files: [], turnStartMs: null, turnEndMs: null };
    const snapshot = { windowAnchorKey: null, viewportTopKey: card.key, restoreClientId: 'user', offset: 12, isNearBottom: false };
    expect(resolveSavedViewportKey([source, card], snapshot)).toBe(card.key);
    expect(resolveSavedViewportKey([source], snapshot)).toBe(source.key);
    expect(resolveSavedViewportKey([], snapshot)).toBeNull();
  });
});

describe('tool media collection ids', () => {
  it('numbers only gallery images and skips 3D model posters', () => {
    const items = [
      {
        kind: 'image',
        url: 'cindy-media://blobs/poster.png',
        modelFile: { provider: 'cindy', url: 'cindy-media://blobs/model.glb', format: 'GLB' },
      },
      { kind: 'image', url: 'cindy-media://blobs/a.png' },
      { kind: 'image', url: 'cindy-media://blobs/b.png' },
    ] as ToolMediaItem[];

    expect(toolMediaImageItemId('row', items, 0)).toBeUndefined();
    expect(toolMediaImageItemId('row', items, 1)).toBe('row:image:0');
    expect(toolMediaImageItemId('row', items, 2)).toBe('row:image:1');
  });
});
