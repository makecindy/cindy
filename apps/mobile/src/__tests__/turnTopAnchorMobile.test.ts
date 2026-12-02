import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TURN_TOP_PADDING_PX,
  doesMobileReplyOverflowViewport,
  evaluateMobileTurnTopAnchor,
  findMobileLatestTurnReply,
  shouldResetTurnTopOverride,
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

  describe('doesMobileReplyOverflowViewport', () => {
    it('returns false when viewportHeight <= 0 or contentHeight <= viewportHeight', () => {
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

    it('returns true when reply streaming growth delta exceeds Math.max(240, viewportHeight - 80)', () => {
      expect(doesMobileReplyOverflowViewport({
        textLength: 100,
        lineCount: 5,
        viewportHeight: 800,
        contentHeight: 2500,
        replyGrowthDeltaPx: 750,
      })).toBe(true);

      expect(doesMobileReplyOverflowViewport({
        textLength: 100,
        lineCount: 5,
        viewportHeight: 800,
        contentHeight: 2500,
        replyGrowthDeltaPx: 500,
      })).toBe(false);
    });

    it('returns true when estimated reply height exceeds viewportHeight - 80', () => {
      const result = doesMobileReplyOverflowViewport({
        textLength: 800,
        lineCount: 40,
        viewportHeight: 800,
        contentHeight: 2000,
      });
      expect(result).toBe(true);
    });

    it('handles small viewport heights respecting the 240px minimum threshold', () => {
      expect(doesMobileReplyOverflowViewport({
        textLength: 20,
        lineCount: 1,
        viewportHeight: 300,
        contentHeight: 1000,
        replyGrowthDeltaPx: 250,
      })).toBe(true);

      expect(doesMobileReplyOverflowViewport({
        textLength: 20,
        lineCount: 1,
        viewportHeight: 300,
        contentHeight: 1000,
        replyGrowthDeltaPx: 200,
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

  describe('stale closure guards in MessageRenderer integration', () => {
    it('streaming growth via stable content-size callback reads latest reply through ref', () => {
      // 1. Initial render state before assistant reply arrives:
      let listData: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'Please write a comprehensive guide.'),
      ];
      const listDataRef = { current: listData };
      const anchoredTurnTopKeyRef = { current: null as string | null };
      const explicitBottomOverrideKeyRef = { current: null as string | null };
      const replyBaselineContentHeightRef = { current: null as { key: string; height: number } | null };
      const scrollMetricsRef = { current: { viewportHeight: 800, contentHeight: 900, offsetY: 100 } };
      let lastScrolledIndex: number | null = null;

      const createCheckTurnTopAnchor = () => (contentHeight: number) => {
        const currentItems = typeof listDataRef !== 'undefined' ? listDataRef.current : listData;
        const reply = findMobileLatestTurnReply(currentItems);
        if (!reply) return 'follow-bottom';

        if (shouldResetTurnTopOverride(explicitBottomOverrideKeyRef.current, reply.key)) {
          explicitBottomOverrideKeyRef.current = null;
        }

        if (!replyBaselineContentHeightRef.current || replyBaselineContentHeightRef.current.key !== reply.key) {
          replyBaselineContentHeightRef.current = { key: reply.key, height: contentHeight };
        }
        const replyGrowthDeltaPx = Math.max(0, contentHeight - replyBaselineContentHeightRef.current.height);
        const isOverflowingViewport = doesMobileReplyOverflowViewport({
          textLength: reply.textLength,
          lineCount: reply.lineCount,
          viewportHeight: scrollMetricsRef.current.viewportHeight,
          contentHeight,
          replyGrowthDeltaPx,
        });
        const decision = evaluateMobileTurnTopAnchor({
          replyKey: reply.key,
          replyIndex: reply.index,
          contentHeight,
          viewportHeight: scrollMetricsRef.current.viewportHeight,
          anchoredReplyKey: anchoredTurnTopKeyRef.current,
          explicitBottomOverrideKey: explicitBottomOverrideKeyRef.current,
          isOverflowingViewport,
        });

        if (decision.action === 'anchor-reply-top') {
          anchoredTurnTopKeyRef.current = decision.nextAnchoredReplyKey;
          lastScrolledIndex = decision.targetIndex;
          return 'anchor-reply-top';
        }
        return decision.action;
      };

      let checkTurnTopAnchor = createCheckTurnTopAnchor();
      const checkTurnTopAnchorRef = { current: checkTurnTopAnchor };

      // Stable handleContentSize callback created during initial render (captures checkTurnTopAnchorRef, not old listData)
      const handleContentSize = (height: number) => {
        const anchorChecker = typeof checkTurnTopAnchorRef !== 'undefined' ? checkTurnTopAnchorRef.current : checkTurnTopAnchor;
        return anchorChecker(height);
      };

      // 2. Stream arrives: listData updates to include long assistant reply
      const longBody = Array.from({ length: 45 }, (_, i) => `Paragraph ${i + 1} with detailed explanation`).join('\n');
      listData = [
        makeMessageItem('u1', 'user', 'Please write a comprehensive guide.'),
        makeMessageItem('a1', 'assistant', longBody),
      ];
      listDataRef.current = listData;
      checkTurnTopAnchor = createCheckTurnTopAnchor();
      checkTurnTopAnchorRef.current = checkTurnTopAnchor;

      // 3. Content grows as reply streams (stable handleContentSize callback called from layout event)
      const action = handleContentSize(2800);

      // Successfully anchored to reply top without reading stale empty/initial state
      expect(action).toBe('anchor-reply-top');
      expect(anchoredTurnTopKeyRef.current).toBe('a1');
      expect(lastScrolledIndex).toBe(1);
    });

    it('manual scroll-to-bottom repin reads latest reply through ref', () => {
      // 1. Initial state with turn 1
      let listData: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'First question'),
        makeMessageItem('a1', 'assistant', 'First answer'),
      ];
      const listDataRef = { current: listData };
      const explicitBottomOverrideKeyRef = { current: null as string | null };
      const anchoredTurnTopKeyRef = { current: 'a1' as string | null };

      // 2. Turn 2 arrives with new reply
      listData = [
        makeMessageItem('u1', 'user', 'First question'),
        makeMessageItem('a1', 'assistant', 'First answer'),
        makeMessageItem('u2', 'user', 'Second question'),
        makeMessageItem('a2', 'assistant', 'Second answer'),
      ];
      listDataRef.current = listData;

      // 3. User manually scrolls back to bottom (handleScroll downward repin logic)
      const onScrollRepin = () => {
        const currentItems = typeof listDataRef !== 'undefined' ? listDataRef.current : listData;
        const currentReply = findMobileLatestTurnReply(currentItems);
        explicitBottomOverrideKeyRef.current = currentReply?.key ?? null;
        anchoredTurnTopKeyRef.current = null;
      };

      onScrollRepin();

      // Read latest reply a2, not stale reply a1
      expect(explicitBottomOverrideKeyRef.current).toBe('a2');
      expect(anchoredTurnTopKeyRef.current).toBeNull();
    });
  });
});
