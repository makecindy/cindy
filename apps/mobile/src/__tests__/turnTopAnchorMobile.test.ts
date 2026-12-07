import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import * as scrollModel from '@/session/messageScroll';
import {
  DEFAULT_TURN_TOP_PADDING_PX,
  doesMobileReplyOverflowViewport,
  evaluateMobileTurnTopAnchor,
  findMobileLatestTurnReply,
  shouldResetTurnTopOverride,
  visibleMarkdownTextForHeightEstimate,
  type MobileTurnReplyLike,
} from '@/session/messageScroll';
import type { MobileMessageRenderItem } from '@/session/messageRenderModel';
import type { NormalizedRemoteMessage } from '@/session/messageNormalize';

function makeMessageItem(
  key: string,
  role: 'user' | 'assistant' | 'tool_use' | 'thinking',
  body: string,
  extraMessage: Partial<NormalizedRemoteMessage> = {},
): MobileMessageRenderItem {
  return {
    type: 'message',
    key,
    message: {
      key,
      role,
      kind: role === 'tool_use' ? 'tool' : role === 'thinking' ? 'thinking' : role,
      label: role,
      body,
      align: role === 'user' ? 'user' : 'agent',
      createdAt: '2026-03-30T00:00:00Z',
      source: {
        id: `id-${key}`,
        clientId: `cid-${key}`,
        role,
        content: body,
        createdAt: '2026-03-30T00:00:00Z',
      } as any,
      ...extraMessage,
    },
  };
}

function makeWorkGroupItem(key: string): MobileMessageRenderItem {
  return {
    type: 'work_group',
    key,
    children: [],
  };
}

function makeToolGroupItem(key: string): MobileMessageRenderItem {
  return {
    type: 'tool_group',
    key,
    tools: [],
  };
}

function makeSubagentGroupItem(key: string): MobileMessageRenderItem {
  return {
    type: 'subagent_group',
    key,
    header: { description: null, subagentType: null },
    childItems: [],
    summary: null,
    status: 'completed',
  };
}

function makeThinkingItem(key: string, body: string): MobileMessageRenderItem {
  return {
    type: 'thinking',
    key,
    redacted: false,
    message: {
      key,
      role: 'thinking',
      kind: 'thinking',
      label: 'thinking',
      body,
      align: 'agent',
      createdAt: '2026-03-30T00:00:00Z',
      source: {
        id: `id-${key}`,
        clientId: `cid-${key}`,
        role: 'thinking',
        content: body,
        createdAt: '2026-03-30T00:00:00Z',
      } as any,
    },
  };
}

describe('turnTopAnchorMobile', () => {
  describe('findMobileLatestTurnReply', () => {
    it('returns null for an empty list', () => {
      expect(findMobileLatestTurnReply([])).toBeNull();
    });

    it('returns null when there are only user messages', () => {
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'hello'),
      ];
      expect(findMobileLatestTurnReply(items)).toBeNull();
    });

    it('returns null if assistant content is empty or whitespace only', () => {
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'hello'),
        makeMessageItem('a1', 'assistant', '   \n  '),
      ];
      expect(findMobileLatestTurnReply(items)).toBeNull();
    });

    it('finds the assistant reply after the latest user message with accurate textLength and lineCount', () => {
      const body = 'First line\nSecond line\nThird line';
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'hello'),
        makeMessageItem('a1', 'assistant', body),
      ];
      const result = findMobileLatestTurnReply(items);
      expect(result).toEqual({
        key: 'a1',
        index: 1,
        textLength: body.length,
        lineCount: 3,
      });
    });

    it('skips tool groups, work groups, subagent groups and thinking items to locate the substantive reply', () => {
      const body = 'Here is the result after tool processing.';
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'run tool'),
        makeThinkingItem('th1', 'thinking...'),
        makeWorkGroupItem('wg1'),
        makeToolGroupItem('tg1'),
        makeSubagentGroupItem('sg1'),
        makeMessageItem('a1', 'assistant', body),
      ];
      const result = findMobileLatestTurnReply(items);
      expect(result).toEqual({
        key: 'a1',
        index: 5,
        textLength: body.length,
        lineCount: 1,
      });
    });

    it('skips progress assistant before work_group and picks final assistant', () => {
      const progressBody = 'Let me check the files...';
      const finalBody = 'Here is the final answer after tool completion.';
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'investigate issue'),
        makeMessageItem('a-progress', 'assistant', progressBody),
        makeWorkGroupItem('wg1'),
        makeMessageItem('a-final', 'assistant', finalBody),
      ];
      const result = findMobileLatestTurnReply(items);
      expect(result).toEqual({
        key: 'a-final',
        index: 3,
        textLength: finalBody.length,
        lineCount: 1,
      });
    });

    it('returns null when work_group is still running after progress assistant', () => {
      const progressBody = 'Let me check the files...';
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'investigate issue'),
        makeMessageItem('a-progress', 'assistant', progressBody),
        makeWorkGroupItem('wg1'),
      ];
      const result = findMobileLatestTurnReply(items);
      expect(result).toBeNull();
    });

    it('selects the first substantive assistant reply after the LATEST user message across multiple turns', () => {
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'turn 1'),
        makeMessageItem('a1', 'assistant', 'reply 1'),
        makeMessageItem('u2', 'user', 'turn 2'),
        makeToolGroupItem('tg2'),
        makeMessageItem('a2', 'assistant', 'reply 2 part 1'),
        makeMessageItem('a3', 'assistant', 'reply 2 part 2'),
      ];
      const result = findMobileLatestTurnReply(items);
      expect(result).toEqual({
        key: 'a2',
        index: 4,
        textLength: 'reply 2 part 1'.length,
        lineCount: 1,
      });
    });

    it('finds initial greeting assistant reply when no user message exists', () => {
      const body = 'Hello, how can I help you?';
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('a0', 'assistant', body),
      ];
      const result = findMobileLatestTurnReply(items);
      expect(result).toEqual({
        key: 'a0',
        index: 0,
        textLength: body.length,
        lineCount: 1,
      });
    });
  });

  describe('visibleMarkdownTextForHeightEstimate', () => {
    it('strips Markdown reference link definitions', () => {
      const input = 'Here is text\n[1]: https://example.com/very/long/url "Title"\nMore text';
      const visible = visibleMarkdownTextForHeightEstimate(input);
      expect(visible).toBe('Here is text\n\nMore text');
    });

    it('replaces image syntax with alt text or empty', () => {
      const input = 'Image: ![a cute dog](https://example.com/dog.png) and ![](https://example.com/anon.png)';
      const visible = visibleMarkdownTextForHeightEstimate(input);
      expect(visible).toBe('Image: a cute dog and ');
    });

    it('replaces inline link syntax with label', () => {
      const input = `[ok](https://example.com/${'a'.repeat(600)})`;
      const visible = visibleMarkdownTextForHeightEstimate(input);
      expect(visible).toBe('ok');
    });

    it('collapses bare long URLs conservatively', () => {
      const input = `Visit https://example.com/${'b'.repeat(200)} today`;
      const visible = visibleMarkdownTextForHeightEstimate(input);
      expect(visible.length).toBeLessThan(100);
      expect(visible.startsWith('Visit https://example.com/')).toBe(true);
    });
  });

  describe('doesMobileReplyOverflowViewport', () => {
    it('returns false when viewportHeight <= 0, contentHeight <= viewportHeight, or unobscuredHeight <= 0', () => {
      expect(doesMobileReplyOverflowViewport({
        textLength: 1000,
        lineCount: 50,
        viewportHeight: 0,
        contentHeight: 2000,
      })).toBe(false);

      expect(doesMobileReplyOverflowViewport({
        textLength: 1000,
        lineCount: 50,
        viewportHeight: 800,
        contentHeight: 600,
      })).toBe(false);

      expect(doesMobileReplyOverflowViewport({
        textLength: 1000,
        lineCount: 50,
        viewportHeight: 800,
        contentHeight: 2000,
        topInsetPx: 450,
        bottomInsetPx: 450,
      })).toBe(false);
    });

    it('returns false for a short 2-line reply at the bottom of long conversation', () => {
      const result = doesMobileReplyOverflowViewport({
        textLength: 40,
        lineCount: 2,
        viewportHeight: 800,
        contentHeight: 3000,
      });
      expect(result).toBe(false);
    });

    it('returns true when reply streaming growth delta exceeds threshold based on unobscured height', () => {
      // Unobscured height with top & bottom chrome: 800 - 96 - 132 = 572px. Threshold: 572 - 16 = 556px.
      expect(doesMobileReplyOverflowViewport({
        textLength: 100,
        lineCount: 5,
        viewportHeight: 800,
        contentHeight: 2500,
        replyGrowthDeltaPx: 600,
        topInsetPx: 96,
        bottomInsetPx: 132,
      })).toBe(true);

      expect(doesMobileReplyOverflowViewport({
        textLength: 100,
        lineCount: 5,
        viewportHeight: 800,
        contentHeight: 2500,
        replyGrowthDeltaPx: 500,
        topInsetPx: 96,
        bottomInsetPx: 132,
      })).toBe(false);

      // Default (0) insets on raw 800px viewport: threshold = 800 - 16 = 784px
      expect(doesMobileReplyOverflowViewport({
        textLength: 100,
        lineCount: 5,
        viewportHeight: 800,
        contentHeight: 2500,
        replyGrowthDeltaPx: 790,
      })).toBe(true);

      expect(doesMobileReplyOverflowViewport({
        textLength: 100,
        lineCount: 5,
        viewportHeight: 800,
        contentHeight: 2500,
        replyGrowthDeltaPx: 500,
      })).toBe(false);
    });

    it('returns true when estimated reply height exceeds unobscured height threshold', () => {
      const result = doesMobileReplyOverflowViewport({
        textLength: 800,
        lineCount: 40,
        viewportHeight: 800,
        contentHeight: 2000,
      });
      expect(result).toBe(true);
    });

    it('handles small viewport heights respecting the 120px minimum threshold', () => {
      // 130 - 16 = 114 < 120 -> threshold is 120
      expect(doesMobileReplyOverflowViewport({
        textLength: 20,
        lineCount: 1,
        viewportHeight: 130,
        contentHeight: 1000,
        replyGrowthDeltaPx: 125,
      })).toBe(true);

      expect(doesMobileReplyOverflowViewport({
        textLength: 20,
        lineCount: 1,
        viewportHeight: 130,
        contentHeight: 1000,
        replyGrowthDeltaPx: 110,
      })).toBe(false);
    });

    it('does not trigger top-anchor for compact markdown link with 600-char URL', () => {
      const longUrlReply = `[ok](https://example.com/${'a'.repeat(600)})`;
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'Status check?'),
        makeMessageItem('a1', 'assistant', longUrlReply),
      ];

      const reply = findMobileLatestTurnReply(items)!;
      expect(reply).not.toBeNull();
      expect(reply.textLength).toBe(2); // 'ok'
      expect(reply.lineCount).toBe(1);

      // On 800px viewport with 96/132 insets (unobscured = 572, threshold = 556)
      const overflows = doesMobileReplyOverflowViewport({
        textLength: reply.textLength,
        lineCount: reply.lineCount,
        viewportHeight: 800,
        contentHeight: 2500,
        topInsetPx: 96,
        bottomInsetPx: 132,
      });

      expect(overflows).toBe(false);
    });

    it('respects measuredReplyHeightPx overriding character estimate cleanly', () => {
      // Short text (2 lines) but measured height is large (600px > 556 threshold)
      expect(doesMobileReplyOverflowViewport({
        textLength: 40,
        lineCount: 2,
        viewportHeight: 800,
        contentHeight: 2500,
        measuredReplyHeightPx: 600,
        topInsetPx: 96,
        bottomInsetPx: 132,
      })).toBe(true);

      // Long text (80 lines) but measured height is small (100px <= 556 threshold)
      expect(doesMobileReplyOverflowViewport({
        textLength: 2000,
        lineCount: 80,
        viewportHeight: 800,
        contentHeight: 2500,
        measuredReplyHeightPx: 100,
        topInsetPx: 96,
        bottomInsetPx: 132,
      })).toBe(false);
    });
  });

  describe('evaluateMobileTurnTopAnchor state machine transitions', () => {
    const viewportHeight = 800;
    const contentHeight = 2500;

    it('follows bottom when reply is short and does not overflow', () => {
      const decision = evaluateMobileTurnTopAnchor({
        replyKey: 'reply-1',
        replyIndex: 3,
        contentHeight,
        viewportHeight,
        anchoredReplyKey: null,
        explicitBottomOverrideKey: null,
        isOverflowingViewport: false,
      });

      expect(decision).toEqual({
        action: 'follow-bottom',
        targetIndex: null,
        nextAnchoredReplyKey: null,
      });
    });

    it('anchors to reply top once when reply overflows viewport', () => {
      const decision = evaluateMobileTurnTopAnchor({
        replyKey: 'reply-1',
        replyIndex: 3,
        contentHeight,
        viewportHeight,
        anchoredReplyKey: null,
        explicitBottomOverrideKey: null,
        isOverflowingViewport: true,
      });

      expect(decision).toEqual({
        action: 'anchor-reply-top',
        targetIndex: 3,
        nextAnchoredReplyKey: 'reply-1',
      });
    });

    it('holds reply top without repeated jumps once anchored', () => {
      const decision = evaluateMobileTurnTopAnchor({
        replyKey: 'reply-1',
        replyIndex: 3,
        contentHeight: contentHeight + 200,
        viewportHeight,
        anchoredReplyKey: 'reply-1',
        explicitBottomOverrideKey: null,
        isOverflowingViewport: true,
      });

      expect(decision).toEqual({
        action: 'hold-reply-top',
        targetIndex: 3,
        nextAnchoredReplyKey: 'reply-1',
      });
    });

    it('yields to follow-bottom when user explicitly overrides for that reply (JumpToBottom)', () => {
      const decision = evaluateMobileTurnTopAnchor({
        replyKey: 'reply-1',
        replyIndex: 3,
        contentHeight: contentHeight + 400,
        viewportHeight,
        anchoredReplyKey: null,
        explicitBottomOverrideKey: 'reply-1',
        isOverflowingViewport: true,
      });

      expect(decision).toEqual({
        action: 'follow-bottom',
        targetIndex: null,
        nextAnchoredReplyKey: null,
      });
    });

    it('resets bottom override on a new user turn and allows anchoring the next reply', () => {
      const previousKey = 'reply-1';
      const nextKey = 'reply-2';

      expect(shouldResetTurnTopOverride(previousKey, nextKey)).toBe(true);
      expect(shouldResetTurnTopOverride(previousKey, previousKey)).toBe(false);

      const decision = evaluateMobileTurnTopAnchor({
        replyKey: nextKey,
        replyIndex: 7,
        contentHeight: 3500,
        viewportHeight,
        anchoredReplyKey: null,
        explicitBottomOverrideKey: null,
        isOverflowingViewport: true,
      });

      expect(decision).toEqual({
        action: 'anchor-reply-top',
        targetIndex: 7,
        nextAnchoredReplyKey: 'reply-2',
      });
    });

    it('retains DEFAULT_TURN_TOP_PADDING_PX constant value of 16', () => {
      expect(DEFAULT_TURN_TOP_PADDING_PX).toBe(16);
    });
  });

// Execute the production callbacks without mounting Markdown/media/native views.
const source = ts.createSourceFile('MessageRenderer.tsx', readFileSync(
  resolve(process.cwd(), 'src/session/MessageRenderer.tsx'), 'utf8',
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const renderer = source.statements.find((node): node is ts.FunctionDeclaration => (
  ts.isFunctionDeclaration(node) && node.name?.text === 'MessageRenderer'
));
const callbackNames = [
  'markProgrammaticScroll', 'clearProgrammaticScroll', 'markMobileMvcpSettle',
  'isUserControllingScroll', 'revealPositionedHistory', 'getTailFollower', 'scrollToEndProgrammatically', 'runStickToLatestVerify',
  'repinAfterViewportExpand',
  'scrollToOffsetProgrammatically', 'scrollToIndexProgrammatically',
  'scrollToBottom', 'handleJumpToBottom', 'checkTurnTopAnchor', 'handleScroll',
  'handleContentSize', 'reconcileReopeningAnchor',
] as const;
type CallbackName = typeof callbackNames[number];
const declarations = renderer!.body!.statements.filter((node) => (
  ts.isVariableStatement(node) && node.declarationList.declarations.some((declaration) => (
    ts.isIdentifier(declaration.name) && callbackNames.includes(declaration.name.text as CallbackName)
  ))
));
const constants = source.statements.filter((node) => (
  ts.isVariableStatement(node) && node.declarationList.declarations.some((declaration) => (
    ts.isIdentifier(declaration.name) && /^MOBILE_PROGRAMMATIC_.*_MS$/.test(declaration.name.text)
  ))
));
const compiled = ts.transpileModule([
  ...constants.map((node) => node.getText(source)),
  ...declarations.map((node) => node.getText(source)),
  `return { ${callbackNames.join(', ')} };`,
].join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function productionHarness(options: {
  topOverlayHeight?: number;
  bottomOverlayHeight?: number;
  viewportHeight?: number;
} = {}) {
  const ref = <T>(current: T) => ({ current });
  const viewportHeight = options.viewportHeight ?? 800;
  const topOverlayHeight = options.topOverlayHeight ?? 96;
  const bottomOverlayHeight = options.bottomOverlayHeight ?? 132;

  const listDataRef = ref<MobileMessageRenderItem[]>([]);
  const scrollMetricsRef = ref({
    viewportHeight,
    contentHeight: 900,
    offsetY: 100,
  });

  const topOverlayHeightRef = ref<number | undefined>(topOverlayHeight);
  const bottomOverlayHeightRef = ref<number | undefined>(bottomOverlayHeight);
  const listTopPaddingRef = ref(topOverlayHeight);
  const listBottomPaddingRef = ref(bottomOverlayHeight);

  const nearBottomRef = ref(true);
  const anchoredTurnTopKeyRef = ref<string | null>(null);
  const explicitBottomOverrideKeyRef = ref<string | null>(null);
  const replyBaselineContentHeightRef = ref<{ key: string; height: number } | null>(null);

  const isDraggingRef = ref(false);
  const isMomentumScrollingRef = ref(false);
  const dragStartOffsetYRef = ref<number | null>(null);
  const pendingViewportExpandPreviousHeightRef = ref(0);
  const historyTouchStartYRef = ref<number | null>(null);
  const historyTouchTriggeredRef = ref(false);
  const userScrollForOlderRef = ref(false);
  const lastAutoLoadEarlierKeyRef = ref<string | null>(null);
  const programmaticScrollGenerationRef = ref(0);
  const programmaticScrollTimerRef = ref<unknown>(null);
  const programmaticScrollInFlightRef = ref(false);
  const programmaticAnimatedScrollInFlightRef = ref(false);
  const programmaticScrollSettleAtRef = ref(0);
  const mvcpSettleAtRef = ref(0);
  const historyActiveRef = ref(true);
  const historyPositioningRef = ref(true);
  const readingOlderRef = ref(false);
  const inlineEditorCountRef = ref(0);
  const nativeScrollEventSequenceRef = ref(0);
  const historyPrependTransactionRef = ref(null);
  const historyAnchorVerifyFrameRef = ref<number | null>(null);
  const queuedLoadEarlierRef = ref(false);
  const acknowledgeCompanionReadRef = ref(vi.fn());
  const reopeningAnchorRef = ref(null);
  const itemsForStructureRef = ref<unknown[]>([]);
  const entryBookmarkRef = ref(null);
  const readingTailRef = ref<{ clientId: string } | undefined>(undefined);
  const readingPositionActiveRef = ref(() => true);
  const initialAnchorDoneRef = ref(true);

  const mockTailFollower = {
    contentChanged: vi.fn(),
    reset: vi.fn(),
    requestEnd: vi.fn((animated?: boolean) => {
      mockListRef.current.scrollToEnd({ animated });
    }),
    reconcile: vi.fn(),
  };
  const tailFollowerRef = ref<any>(mockTailFollower);

  const mockListRef = ref({
    getState: () => ({
      scrollLength: viewportHeight,
      scroll: scrollMetricsRef.current.offsetY,
      data: listDataRef.current,
      sizeAtIndex: () => 100,
    }),
    scrollToEnd: vi.fn((_opts?: { animated?: boolean }) => {
      scrollMetricsRef.current.offsetY = scrollMetricsRef.current.contentHeight - scrollMetricsRef.current.viewportHeight;
    }),
    scrollToIndex: vi.fn(),
    scrollToOffset: vi.fn(),
  });

  const setIsAwayFromBottom = vi.fn();
  const setHasNewMessages = vi.fn();
  const checkTurnTopAnchorRef = ref<any>(null);

  const environment: Record<string, any> = {
    ...scrollModel,
    listData: listDataRef.current,
    listDataRef,
    topOverlayHeight,
    topOverlayHeightRef,
    bottomOverlayHeight,
    bottomOverlayHeightRef,
    listTopPaddingRef,
    listBottomPaddingRef,
    scrollMetricsRef,
    nearBottomRef,
    anchoredTurnTopKeyRef,
    explicitBottomOverrideKeyRef,
    replyBaselineContentHeightRef,
    isDraggingRef,
    isMomentumScrollingRef,
    dragStartOffsetYRef,
    pendingViewportExpandPreviousHeightRef,
    historyTouchStartYRef,
    historyTouchTriggeredRef,
    userScrollForOlderRef,
    lastAutoLoadEarlierKeyRef,
    programmaticScrollGenerationRef,
    programmaticScrollTimerRef,
    programmaticScrollInFlightRef,
    programmaticAnimatedScrollInFlightRef,
    programmaticScrollSettleAtRef,
    mvcpSettleAtRef,
    historyActiveRef,
    historyPositioningRef,
    readingOlderRef,
    inlineEditorCountRef,
    nativeScrollEventSequenceRef,
    historyPrependTransactionRef,
    historyAnchorVerifyFrameRef,
    queuedLoadEarlierRef,
    acknowledgeCompanionReadRef,
    reopeningAnchorRef,
    itemsForStructureRef,
    readingPositionActiveRef,
    remoteDeviceId: 'remote-device',
    scrollResetKey: 'session',
    reopeningPosition: undefined,
    captureCurrentHistoryAnchor: vi.fn(() => null),
    getCurrentHistoryTopOffsetAdjustment: vi.fn(() => 0),
    resolveMobileMessageHistoryAnchorOffset: vi.fn(() => 600),
    initialAnchorDoneRef,
    initialRevealProgress: { setValue: vi.fn() },
    setListRevealed: vi.fn(),
    tailFollowerRef,
    listRef: mockListRef,
    setIsAwayFromBottom,
    setHasNewMessages,
    setPreviousUserTarget: vi.fn(),
    refreshPreviousUserTarget: vi.fn(),
    attemptAutoLoadEarlier: vi.fn(),
    handoffHistoryPrependToUser: vi.fn(),
    scheduleHistoryPrependUserHandoffSettle: vi.fn(),
    scheduleQueuedLoadEarlierFlush: vi.fn(),
    scheduleStickyShareCheck: vi.fn(),
    scheduleHistoryAnchorRestore: vi.fn(),
    restoreHistoryAnchorOnce: vi.fn(),
    cancelHistoryPrependTransaction: vi.fn(),
    mobileDebugEnabled: () => false,
    mobileDebugLog: vi.fn(),
    sampleScrollDebug: () => false,
    useCallback: (cb: any) => cb,
    processViewport: {
      inspecting: ref(false),
      scroll: vi.fn(() => false),
      resume: vi.fn(),
    },
    richContent: { onScroll: vi.fn() },
    readingPosition: { write: vi.fn() },
    saveCurrentReadingPosition: vi.fn(),
    refreshReadingPositionAfterResize: vi.fn(),
    takeOverEntryPosition: vi.fn(),
    messageListVisibility: { viewportChanged() {} },
    shareSelectionActiveRef: ref(false),
    entryBookmarkRef,
    readingTailRef,
    MOBILE_ANCHOR_VERIFY_TOLERANCE: 4,
    checkTurnTopAnchorRef,
  };

  const callbacks = new Function(...Object.keys(environment), compiled)(
    ...Object.values(environment),
  ) as Record<CallbackName, (...args: unknown[]) => any>;

  checkTurnTopAnchorRef.current = callbacks.checkTurnTopAnchor;

  const scrollEvent = (offsetY: number, contentHeight = scrollMetricsRef.current.contentHeight) => ({
    nativeEvent: {
      contentSize: { height: contentHeight },
      contentOffset: { y: offsetY },
      layoutMeasurement: { height: viewportHeight },
    },
  });

  return {
    callbacks,
    listDataRef,
    scrollMetricsRef,
    nearBottomRef,
    anchoredTurnTopKeyRef,
    explicitBottomOverrideKeyRef,
    replyBaselineContentHeightRef,
    mockTailFollower,
    mockListRef,
    setIsAwayFromBottom,
    setHasNewMessages,
    checkTurnTopAnchorRef,
    scrollEvent,
  };
}

  describe('real production MessageRenderer callbacks', () => {
    it('anchors once below top chrome when reply grows past unobscured viewport and holds on further growth', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      // unobscuredHeight = 800 - 96 - 132 = 572px. Threshold = Math.max(120, 572 - 16) = 556px.

      // 1. Initial user message:
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Please write a comprehensive guide.'),
      ];
      h.scrollMetricsRef.current.contentHeight = 900;
      h.scrollMetricsRef.current.offsetY = 100;

      // 2. Assistant reply arrives:
      const longBody = Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1} with detailed explanation`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Please write a comprehensive guide.'),
        makeMessageItem('a1', 'assistant', longBody),
      ];

      // 3. Content size grows past unobscured height (growth delta = 1500 - 900 = 600 > 556, while < 720 raw viewport):
      h.callbacks.handleContentSize(400, 1500);

      // Anchors once via scrollToIndex with viewPosition: 0 and viewOffset: 96 + 16 = 112 (below top chrome!)
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({
        index: 1,
        viewPosition: 0,
        viewOffset: 112,
        animated: false,
      }));
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.setIsAwayFromBottom).toHaveBeenCalledWith(true);
      expect(h.mockTailFollower.contentChanged).not.toHaveBeenCalled();

      // Subsequent handleContentSize updates hold the top anchor without calling scrollToIndex again
      h.callbacks.handleContentSize(400, 1700);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.mockTailFollower.contentChanged).not.toHaveBeenCalled();
    });

    it('clears anchor and tracks bottom on manual scroll-to-bottom via real handleScroll', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      const longBody = Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1} with detailed explanation`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Please write a comprehensive guide.'),
        makeMessageItem('a1', 'assistant', longBody),
      ];
      h.scrollMetricsRef.current.contentHeight = 900;
      h.scrollMetricsRef.current.offsetY = 100;

      // Anchor first
      h.callbacks.handleContentSize(400, 1500);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.nearBottomRef.current).toBe(false);

      // User manually scrolls to the bottom
      h.callbacks.clearProgrammaticScroll();
      h.callbacks.handleScroll(h.scrollEvent(700, 1500));

      // Updates explicitBottomOverrideKeyRef using fresh listDataRef.current, clears anchoredTurnTopKeyRef
      expect(h.explicitBottomOverrideKeyRef.current).toBe('a1');
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.nearBottomRef.current).toBe(true);

      // Subsequent handleContentSize flows through tailFollower.contentChanged() without snapping back to top
      h.callbacks.handleContentSize(400, 1800);
      expect(h.mockTailFollower.contentChanged).toHaveBeenCalledTimes(1);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(1); // Still 1 from initial anchor
    });

    it('clicking handleJumpToBottom overrides current reply and scrolls to end', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      const longBody = Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1} with detailed explanation`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Please write a comprehensive guide.'),
        makeMessageItem('a1', 'assistant', longBody),
      ];
      h.scrollMetricsRef.current.contentHeight = 900;
      h.scrollMetricsRef.current.offsetY = 100;

      // Anchor to top
      h.callbacks.handleContentSize(400, 1500);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');

      // Click jump to bottom
      h.callbacks.handleJumpToBottom();

      expect(h.explicitBottomOverrideKeyRef.current).toBe('a1');
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.mockTailFollower.requestEnd).toHaveBeenCalledWith(true, true);
    });

    it('releases stale pre-tool top-anchor when tool arrives and follows bottom on subsequent short reply', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      const preambleBody = Array.from({ length: 30 }, (_, i) => `Preamble paragraph ${i + 1}`).join('\n');

      // 1. User message + pre-tool preamble
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Analyze the repository'),
        makeMessageItem('a-preamble', 'assistant', preambleBody),
      ];
      h.scrollMetricsRef.current.contentHeight = 900;
      h.scrollMetricsRef.current.offsetY = 100;

      // Content grows -> preamble is auto-anchored at top
      h.callbacks.handleContentSize(400, 1500);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a-preamble');
      expect(h.nearBottomRef.current).toBe(false);

      // 2. Tool / work rows arrive (making reply === null)
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Analyze the repository'),
        makeMessageItem('a-preamble', 'assistant', preambleBody),
        makeWorkGroupItem('wg1'),
      ];

      // Content size updates: stale anchor is released, nearBottom restored, follows bottom
      h.callbacks.handleContentSize(400, 1600);
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.nearBottomRef.current).toBe(true);
      expect(h.setIsAwayFromBottom).toHaveBeenCalledWith(false);

      // 3. Subsequent short final reply arrives
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Analyze the repository'),
        makeMessageItem('a-preamble', 'assistant', preambleBody),
        makeWorkGroupItem('wg1'),
        makeMessageItem('a-final', 'assistant', 'Analysis complete. All 3 tests passed.'),
      ];

      // Final reply is short -> naturally follows bottom cleanly without staying stuck on old anchor
      h.callbacks.handleContentSize(400, 1650);
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.nearBottomRef.current).toBe(true);
      expect(h.mockTailFollower.contentChanged).toHaveBeenCalled();
    });
  });
});
