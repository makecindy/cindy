import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TURN_TOP_PADDING_PX,
  doesMobileReplyOverflowViewport,
  evaluateMobileTurnTopAnchor,
  findMobileLatestTurnReply,
  shouldResetTurnTopOverride,
  type MobileTurnReplyLike,
} from '@/session/messageScroll';

describe('turnTopAnchorMobile', () => {
  describe('findMobileLatestTurnReply', () => {
    it('returns null for an empty list', () => {
      expect(findMobileLatestTurnReply([])).toBeNull();
    });

    it('returns null when there are only user messages', () => {
      const items: MobileTurnReplyLike[] = [
        { key: 'u1', type: 'message', message: { role: 'user', content: 'hello' } },
      ];
      expect(findMobileLatestTurnReply(items)).toBeNull();
    });

    it('returns null if assistant content is empty or whitespace only', () => {
      const items: MobileTurnReplyLike[] = [
        { key: 'u1', type: 'message', message: { role: 'user', content: 'hello' } },
        { key: 'a1', type: 'message', message: { role: 'assistant', content: '   \n  ' } },
      ];
      expect(findMobileLatestTurnReply(items)).toBeNull();
    });

    it('finds the assistant reply after the latest user message with accurate textLength and lineCount', () => {
      const content = 'First line\nSecond line\nThird line';
      const items: MobileTurnReplyLike[] = [
        { key: 'u1', type: 'message', message: { role: 'user', content: 'hello' } },
        { key: 'a1', type: 'message', message: { role: 'assistant', content } },
      ];
      const result = findMobileLatestTurnReply(items);
      expect(result).toEqual({
        key: 'a1',
        index: 1,
        textLength: content.length,
        lineCount: 3,
      });
    });

    it('skips tool groups, work groups, subagent groups and thinking items to locate the substantive reply', () => {
      const content = 'Here is the result after tool processing.';
      const items: MobileTurnReplyLike[] = [
        { key: 'u1', type: 'message', message: { role: 'user', content: 'run tool' } },
        { key: 'th1', type: 'thinking', message: { role: 'assistant', content: 'thinking...' } },
        { key: 'wg1', type: 'work_group' },
        { key: 'tg1', type: 'tool_group' },
        { key: 'sg1', type: 'subagent_group' },
        { key: 'syn1', type: 'synthetic_trigger' },
        { key: 'a1', type: 'message', message: { role: 'assistant', content } },
      ];
      const result = findMobileLatestTurnReply(items);
      expect(result).toEqual({
        key: 'a1',
        index: 6,
        textLength: content.length,
        lineCount: 1,
      });
    });

    it('selects the first substantive assistant reply after the LATEST user message across multiple turns', () => {
      const items: MobileTurnReplyLike[] = [
        { key: 'u1', type: 'message', message: { role: 'user', content: 'turn 1' } },
        { key: 'a1', type: 'message', message: { role: 'assistant', content: 'reply 1' } },
        { key: 'u2', type: 'message', message: { role: 'user', content: 'turn 2' } },
        { key: 'tg2', type: 'tool_group' },
        { key: 'a2', type: 'message', message: { role: 'assistant', content: 'reply 2 part 1' } },
        { key: 'a3', type: 'message', message: { role: 'assistant', content: 'reply 2 part 2' } },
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
      const content = 'Hello, how can I help you?';
      const items: MobileTurnReplyLike[] = [
        { key: 'a0', type: 'message', message: { role: 'assistant', content } },
      ];
      const result = findMobileLatestTurnReply(items);
      expect(result).toEqual({
        key: 'a0',
        index: 0,
        textLength: content.length,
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
      // Content height is large (long history), but reply itself is very short
      const result = doesMobileReplyOverflowViewport({
        textLength: 40,
        lineCount: 2,
        viewportHeight: 800,
        contentHeight: 3000,
      });
      expect(result).toBe(false);
    });

    it('returns true when reply streaming growth delta exceeds Math.max(240, viewportHeight - 80)', () => {
      // viewportHeight = 800 -> threshold = Math.max(240, 720) = 720
      expect(doesMobileReplyOverflowViewport({
        textLength: 100,
        lineCount: 5,
        viewportHeight: 800,
        contentHeight: 2500,
        replyGrowthDeltaPx: 750,
      })).toBe(true);

      // replyGrowthDeltaPx = 500 (< 720) and short reply -> false
      expect(doesMobileReplyOverflowViewport({
        textLength: 100,
        lineCount: 5,
        viewportHeight: 800,
        contentHeight: 2500,
        replyGrowthDeltaPx: 500,
      })).toBe(false);
    });

    it('returns true when estimated reply height exceeds viewportHeight - 80', () => {
      // 40 lines of text -> estimatedLines = 40 -> estimatedHeight = 40 * 22 = 880 > 720
      const result = doesMobileReplyOverflowViewport({
        textLength: 800,
        lineCount: 40,
        viewportHeight: 800,
        contentHeight: 2000,
      });
      expect(result).toBe(true);
    });

    it('handles small viewport heights respecting the 240px minimum threshold', () => {
      // viewportHeight = 300 -> Math.max(240, 300 - 80) = 240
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
        contentHeight: contentHeight + 200, // content grows further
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

      // New reply after reset
      const decision = evaluateMobileTurnTopAnchor({
        replyKey: nextKey,
        replyIndex: 7,
        contentHeight: 3500,
        viewportHeight,
        anchoredReplyKey: null,
        explicitBottomOverrideKey: null, // reset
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
});
