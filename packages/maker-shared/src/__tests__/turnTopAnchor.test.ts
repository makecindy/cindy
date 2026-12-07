import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TURN_TOP_PADDING_PX,
  computePinnedScrollTop,
  evaluateMobileTurnTopAnchor,
  findLatestTurnReplyKey,
  shouldResetTurnTopOverride,
  type TurnReplyCandidate,
} from '../turnTopAnchor.js';

describe('turnTopAnchor', () => {
  describe('DEFAULT_TURN_TOP_PADDING_PX', () => {
    it('defines visual breathing room as 16px', () => {
      expect(DEFAULT_TURN_TOP_PADDING_PX).toBe(16);
    });
  });

  describe('findLatestTurnReplyKey', () => {
    it('returns null for an empty candidate list', () => {
      expect(findLatestTurnReplyKey([])).toBeNull();
    });

    it('returns null when there are only user items', () => {
      const items: TurnReplyCandidate[] = [
        { key: 'u1', kind: 'user' },
        { key: 'u2', kind: 'user' },
      ];
      expect(findLatestTurnReplyKey(items)).toBeNull();
    });

    it('returns null when AI is only running tool / other work without assistant reply yet', () => {
      const items: TurnReplyCandidate[] = [
        { key: 'u1', kind: 'user' },
        { key: 'wg1', kind: 'other' },
        { key: 'wg2', kind: 'other' },
      ];
      expect(findLatestTurnReplyKey(items)).toBeNull();
    });

    it('finds the assistant reply after the user turn', () => {
      const items: TurnReplyCandidate[] = [
        { key: 'u1', kind: 'user' },
        { key: 'wg1', kind: 'work' },
        { key: 'a1', kind: 'assistant' },
      ];
      expect(findLatestTurnReplyKey(items)).toBe('a1');
    });

    it('skips progress assistant before work and picks final assistant', () => {
      // user -> assistant(progress) -> work -> assistant(final)
      const items: TurnReplyCandidate[] = [
        { key: 'u1', kind: 'user' },
        { key: 'a-progress', kind: 'assistant' },
        { key: 'w1', kind: 'work' },
        { key: 'a-final', kind: 'assistant' },
      ];
      expect(findLatestTurnReplyKey(items)).toBe('a-final');
    });

    it('returns null when work is still running after progress assistant', () => {
      // user -> assistant(progress) -> work (still running)
      const items: TurnReplyCandidate[] = [
        { key: 'u1', kind: 'user' },
        { key: 'a-progress', kind: 'assistant' },
        { key: 'w1', kind: 'work' },
      ];
      expect(findLatestTurnReplyKey(items)).toBeNull();
    });

    it('picks first assistant after work and ignores trailing other metadata', () => {
      // user -> work -> assistant(final1) -> assistant(final2) -> other(meta)
      const items: TurnReplyCandidate[] = [
        { key: 'u1', kind: 'user' },
        { key: 'w1', kind: 'work' },
        { key: 'a-final1', kind: 'assistant' },
        { key: 'a-final2', kind: 'assistant' },
        { key: 'meta1', kind: 'other' },
      ];
      expect(findLatestTurnReplyKey(items)).toBe('a-final1');
    });

    it('returns the first assistant reply in the latest turn when multiple assistant blocks exist', () => {
      const items: TurnReplyCandidate[] = [
        { key: 'u1', kind: 'user' },
        { key: 'a1', kind: 'assistant' },
        { key: 'a2', kind: 'assistant' },
      ];
      expect(findLatestTurnReplyKey(items)).toBe('a1');
    });

    it('finds the assistant reply of the latest user turn across multiple turns', () => {
      const items: TurnReplyCandidate[] = [
        { key: 'u1', kind: 'user' },
        { key: 'a1', kind: 'assistant' },
        { key: 'u2', kind: 'user' },
        { key: 'wg2', kind: 'other' },
        { key: 'a2', kind: 'assistant' },
      ];
      expect(findLatestTurnReplyKey(items)).toBe('a2');
    });

    it('ignores assistant replies from prior turns when current turn has none yet', () => {
      const items: TurnReplyCandidate[] = [
        { key: 'u1', kind: 'user' },
        { key: 'a1', kind: 'assistant' },
        { key: 'u2', kind: 'user' },
        { key: 'wg2', kind: 'other' },
      ];
      expect(findLatestTurnReplyKey(items)).toBeNull();
    });

    it('skips assistant items with hasContent: false until one with content is found', () => {
      const items: TurnReplyCandidate[] = [
        { key: 'u1', kind: 'user' },
        { key: 'a-empty', kind: 'assistant', hasContent: false },
        { key: 'a-ready', kind: 'assistant', hasContent: true },
      ];
      expect(findLatestTurnReplyKey(items)).toBe('a-ready');
    });

    it('returns null if all assistant items in the latest turn have hasContent: false', () => {
      const items: TurnReplyCandidate[] = [
        { key: 'u1', kind: 'user' },
        { key: 'a-empty', kind: 'assistant', hasContent: false },
      ];
      expect(findLatestTurnReplyKey(items)).toBeNull();
    });

    it('works when no user item exists (search starts from index 0)', () => {
      const items: TurnReplyCandidate[] = [
        { key: 'other1', kind: 'other' },
        { key: 'a1', kind: 'assistant' },
      ];
      expect(findLatestTurnReplyKey(items)).toBe('a1');
    });
  });

  describe('computePinnedScrollTop', () => {
    it('pins to reply top when reply overflows viewport and clamping is allowed', () => {
      const result = computePinnedScrollTop({
        scrollHeight: 2000,
        clientHeight: 800,
        anchorTopInContent: 500,
        allowTopAnchor: true,
      });

      // maxScrollTop = 1200; anchorScrollTop = 500 - 16 = 484
      expect(result).toEqual({
        scrollTop: 484,
        anchoredAtTop: true,
      });
    });

    it('respects custom topPaddingPx', () => {
      const result = computePinnedScrollTop({
        scrollHeight: 2000,
        clientHeight: 800,
        anchorTopInContent: 500,
        topPaddingPx: 32,
        allowTopAnchor: true,
      });

      // anchorScrollTop = 500 - 32 = 468
      expect(result).toEqual({
        scrollTop: 468,
        anchoredAtTop: true,
      });
    });

    it('falls back to maxScrollTop when reply fits entirely in viewport (short reply)', () => {
      const result = computePinnedScrollTop({
        scrollHeight: 850,
        clientHeight: 800,
        anchorTopInContent: 700,
        allowTopAnchor: true,
      });

      // maxScrollTop = 50; anchorScrollTop = 700 - 16 = 684
      // maxScrollTop (50) is not > anchorScrollTop (684)
      expect(result).toEqual({
        scrollTop: 50,
        anchoredAtTop: false,
      });
    });

    it('falls back to maxScrollTop when allowTopAnchor is false', () => {
      const result = computePinnedScrollTop({
        scrollHeight: 2000,
        clientHeight: 800,
        anchorTopInContent: 500,
        allowTopAnchor: false,
      });

      expect(result).toEqual({
        scrollTop: 1200,
        anchoredAtTop: false,
      });
    });

    it('falls back to maxScrollTop when allowTopAnchor is omitted', () => {
      const result = computePinnedScrollTop({
        scrollHeight: 2000,
        clientHeight: 800,
        anchorTopInContent: 500,
      });

      expect(result).toEqual({
        scrollTop: 1200,
        anchoredAtTop: false,
      });
    });

    it('falls back to maxScrollTop when anchorTopInContent is null', () => {
      const result = computePinnedScrollTop({
        scrollHeight: 2000,
        clientHeight: 800,
        anchorTopInContent: null,
        allowTopAnchor: true,
      });

      expect(result).toEqual({
        scrollTop: 1200,
        anchoredAtTop: false,
      });
    });

    it('falls back to maxScrollTop when anchorTopInContent is non-finite / NaN', () => {
      const result = computePinnedScrollTop({
        scrollHeight: 2000,
        clientHeight: 800,
        anchorTopInContent: Number.NaN,
        allowTopAnchor: true,
      });

      expect(result).toEqual({
        scrollTop: 1200,
        anchoredAtTop: false,
      });
    });

    it('falls back to maxScrollTop when replyHeightPx fits inside viewport (short reply with tall footer)', () => {
      // scrollHeight = 2000, clientHeight = 700, anchorTopInContent = 1200
      // maxScrollTop = 1300, anchorScrollTop = 1200 - 16 = 1184 (maxScrollTop > anchorScrollTop)
      // but replyHeightPx = 60 <= 700 - 16 = 684 -> stays anchoredAtTop: false
      const shortResult = computePinnedScrollTop({
        scrollHeight: 2000,
        clientHeight: 700,
        anchorTopInContent: 1200,
        replyHeightPx: 60,
        allowTopAnchor: true,
      });

      expect(shortResult).toEqual({
        scrollTop: 1300,
        anchoredAtTop: false,
      });

      // tall reply (replyHeightPx: 900 > 684) -> anchoredAtTop: true
      const tallResult = computePinnedScrollTop({
        scrollHeight: 2000,
        clientHeight: 700,
        anchorTopInContent: 1200,
        replyHeightPx: 900,
        allowTopAnchor: true,
      });

      expect(tallResult).toEqual({
        scrollTop: 1184,
        anchoredAtTop: true,
      });
    });

    it('clamps anchorScrollTop to at least 0 when anchorTopInContent is smaller than padding', () => {
      const result = computePinnedScrollTop({
        scrollHeight: 2000,
        clientHeight: 800,
        anchorTopInContent: 10,
        topPaddingPx: 20,
        allowTopAnchor: true,
      });

      // 10 - 20 = -10 -> clamped to 0
      expect(result).toEqual({
        scrollTop: 0,
        anchoredAtTop: true,
      });
    });

    it('handles content shorter than viewport gracefully', () => {
      const result = computePinnedScrollTop({
        scrollHeight: 400,
        clientHeight: 800,
        anchorTopInContent: 100,
        allowTopAnchor: true,
      });

      expect(result).toEqual({
        scrollTop: 0,
        anchoredAtTop: false,
      });
    });

    it('guards non-finite scrollHeight and clientHeight', () => {
      const result = computePinnedScrollTop({
        scrollHeight: Number.NaN,
        clientHeight: Number.POSITIVE_INFINITY,
        anchorTopInContent: 100,
        allowTopAnchor: true,
      });

      expect(result).toEqual({
        scrollTop: 0,
        anchoredAtTop: false,
      });
    });
  });

  describe('evaluateMobileTurnTopAnchor', () => {
    const baseInput = {
      replyKey: 'reply-1',
      replyIndex: 3,
      contentHeight: 2000,
      viewportHeight: 600,
      replyHeight: 800,
      anchoredReplyKey: null,
      explicitBottomOverrideKey: null,
      isOverflowingViewport: false,
    };

    it('anchors to reply top when reply height exceeds viewport minus padding and content overflows', () => {
      // replyHeight (800) > viewportHeight (600) - 16 = 584, contentHeight (2000) > 600
      const decision = evaluateMobileTurnTopAnchor(baseInput);
      expect(decision).toEqual({
        action: 'anchor-reply-top',
        targetIndex: 3,
        nextAnchoredReplyKey: 'reply-1',
      });
    });

    it('anchors to reply top when isOverflowingViewport is true regardless of replyHeight', () => {
      const decision = evaluateMobileTurnTopAnchor({
        ...baseInput,
        replyHeight: null,
        isOverflowingViewport: true,
      });
      expect(decision).toEqual({
        action: 'anchor-reply-top',
        targetIndex: 3,
        nextAnchoredReplyKey: 'reply-1',
      });
    });

    it('holds reply top when already anchored to the same replyKey', () => {
      const decision = evaluateMobileTurnTopAnchor({
        ...baseInput,
        anchoredReplyKey: 'reply-1',
      });
      expect(decision).toEqual({
        action: 'hold-reply-top',
        targetIndex: 3,
        nextAnchoredReplyKey: 'reply-1',
      });
    });

    it('follows bottom when explicitBottomOverrideKey matches replyKey, even if overflowing', () => {
      const decision = evaluateMobileTurnTopAnchor({
        ...baseInput,
        anchoredReplyKey: 'reply-1',
        explicitBottomOverrideKey: 'reply-1',
        isOverflowingViewport: true,
      });
      expect(decision).toEqual({
        action: 'follow-bottom',
        targetIndex: null,
        nextAnchoredReplyKey: null,
      });
    });

    it('follows bottom when replyKey is null or empty', () => {
      const decision = evaluateMobileTurnTopAnchor({
        ...baseInput,
        replyKey: null,
      });
      expect(decision).toEqual({
        action: 'follow-bottom',
        targetIndex: null,
        nextAnchoredReplyKey: null,
      });
    });

    it('follows bottom when replyIndex is negative', () => {
      const decision = evaluateMobileTurnTopAnchor({
        ...baseInput,
        replyIndex: -1,
      });
      expect(decision).toEqual({
        action: 'follow-bottom',
        targetIndex: null,
        nextAnchoredReplyKey: null,
      });
    });

    it('follows bottom when reply does not overflow viewport', () => {
      const decision = evaluateMobileTurnTopAnchor({
        ...baseInput,
        replyHeight: 200,
        isOverflowingViewport: false,
      });
      expect(decision).toEqual({
        action: 'follow-bottom',
        targetIndex: null,
        nextAnchoredReplyKey: null,
      });
    });

    it('follows bottom when contentHeight does not exceed viewportHeight', () => {
      const decision = evaluateMobileTurnTopAnchor({
        ...baseInput,
        contentHeight: 500,
        viewportHeight: 600,
        replyHeight: 700,
        isOverflowingViewport: true,
      });
      expect(decision).toEqual({
        action: 'follow-bottom',
        targetIndex: null,
        nextAnchoredReplyKey: null,
      });
    });
  });

  describe('shouldResetTurnTopOverride', () => {
    it('returns true when transitioning to a new reply key', () => {
      expect(shouldResetTurnTopOverride('reply-1', 'reply-2')).toBe(true);
      expect(shouldResetTurnTopOverride(null, 'reply-1')).toBe(true);
    });

    it('returns false when the reply key has not changed', () => {
      expect(shouldResetTurnTopOverride('reply-1', 'reply-1')).toBe(false);
    });

    it('returns false when nextReplyKey is null', () => {
      expect(shouldResetTurnTopOverride('reply-1', null)).toBe(false);
      expect(shouldResetTurnTopOverride(null, null)).toBe(false);
    });
  });
});
