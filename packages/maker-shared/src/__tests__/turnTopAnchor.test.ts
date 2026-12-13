import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TURN_TOP_PADDING_PX,
  MIN_VISIBLE_REPLY_OPENING_PX,
  computePinnedScrollTop,
  evaluateMobileTurnTopAnchor,
  findLatestTurnAnchor,
  findLatestTurnReplyKey,
  shouldAnchorTurnToQuestion,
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
      const items: TurnReplyCandidate[] = [
        { key: 'u1', kind: 'user' },
        { key: 'a-progress', kind: 'assistant' },
        { key: 'w1', kind: 'work' },
        { key: 'a-final', kind: 'assistant' },
      ];
      expect(findLatestTurnReplyKey(items)).toBe('a-final');
    });

    it('returns null when work is still running after progress assistant', () => {
      const items: TurnReplyCandidate[] = [
        { key: 'u1', kind: 'user' },
        { key: 'a-progress', kind: 'assistant' },
        { key: 'w1', kind: 'work' },
      ];
      expect(findLatestTurnReplyKey(items)).toBeNull();
    });

    it('picks first assistant after work and ignores trailing other metadata', () => {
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

    it('subtracts bottomOverlayPx from readable viewport height when determining if reply fits', () => {
      const tallWithOverlay = computePinnedScrollTop({
        scrollHeight: 2000,
        clientHeight: 800,
        anchorTopInContent: 500,
        bottomOverlayPx: 200,
        replyHeightPx: 700,
        allowTopAnchor: true,
      });

      expect(tallWithOverlay).toEqual({
        scrollTop: 484,
        anchoredAtTop: true,
      });

      const fitsInReadableArea = computePinnedScrollTop({
        scrollHeight: 2000,
        clientHeight: 800,
        anchorTopInContent: 500,
        bottomOverlayPx: 200,
        replyHeightPx: 500,
        allowTopAnchor: true,
      });

      expect(fitsInReadableArea).toEqual({
        scrollTop: 1200,
        anchoredAtTop: false,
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

    it('anchors to anchorIndex when provided while tracking replyKey identity', () => {
      const decision = evaluateMobileTurnTopAnchor({
        ...baseInput,
        anchorIndex: 1,
      });
      expect(decision).toEqual({
        action: 'anchor-reply-top',
        targetIndex: 1,
        nextAnchoredReplyKey: 'reply-1',
      });

      const held = evaluateMobileTurnTopAnchor({
        ...baseInput,
        anchorIndex: 1,
        anchoredTargetIndex: 1,
        anchoredReplyKey: 'reply-1',
      });
      expect(held).toEqual({
        action: 'hold-reply-top',
        targetIndex: 1,
        nextAnchoredReplyKey: 'reply-1',
      });

      const reanchored = evaluateMobileTurnTopAnchor({
        ...baseInput,
        anchorIndex: 3,
        anchoredTargetIndex: 1,
        anchoredReplyKey: 'reply-1',
      });
      expect(reanchored).toEqual({
        action: 'anchor-reply-top',
        targetIndex: 3,
        nextAnchoredReplyKey: 'reply-1',
      });

      const restoredBottomFollow = evaluateMobileTurnTopAnchor({
        ...baseInput,
        replyHeight: 200,
        isOverflowingViewport: false,
        anchorIndex: 3,
        anchoredTargetIndex: 1,
        anchoredReplyKey: 'reply-1',
      });
      expect(restoredBottomFollow).toEqual({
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

  describe('findLatestTurnAnchor', () => {
    it('returns both replyKey and questionKey for a standard user turn', () => {
      const items: TurnReplyCandidate[] = [
        { key: 'u1', kind: 'user', hasContent: true },
        { key: 'w1', kind: 'work' },
        { key: 'a1', kind: 'assistant', hasContent: true },
      ];
      expect(findLatestTurnAnchor(items)).toEqual({
        replyKey: 'a1',
        questionKey: 'u1',
      });
    });

    it('returns questionKey: null when latest turn boundary is a synthetic invisible user item', () => {
      const items: TurnReplyCandidate[] = [
        { key: 'u1', kind: 'user', hasContent: true },
        { key: 'a1', kind: 'assistant', hasContent: true },
        { key: 'synthetic-turn-boundary-a2', kind: 'user', hasContent: false },
        { key: 'a2', kind: 'assistant', hasContent: true },
      ];
      expect(findLatestTurnAnchor(items)).toEqual({
        replyKey: 'a2',
        questionKey: null,
      });
    });

    it('returns questionKey: null when no user item precedes the assistant reply', () => {
      const items: TurnReplyCandidate[] = [
        { key: 'a0', kind: 'assistant', hasContent: true },
      ];
      expect(findLatestTurnAnchor(items)).toEqual({
        replyKey: 'a0',
        questionKey: null,
      });
    });
  });

  describe('shouldAnchorTurnToQuestion', () => {
    it('returns true when question and lead items leave at least MIN_VISIBLE_REPLY_OPENING_PX for reply opening', () => {
      expect(MIN_VISIBLE_REPLY_OPENING_PX).toBe(120);
      expect(
        shouldAnchorTurnToQuestion({
          leadHeightPx: 90,
          readableViewportHeightPx: 700,
        }),
      ).toBe(true);
      expect(
        shouldAnchorTurnToQuestion({
          leadHeightPx: 564,
          readableViewportHeightPx: 700,
        }),
      ).toBe(true);
    });

    it('returns false when question or expanded work pushes reply opening below minimum visibility', () => {
      expect(
        shouldAnchorTurnToQuestion({
          leadHeightPx: 565,
          readableViewportHeightPx: 700,
        }),
      ).toBe(false);
    });

    it('returns false for invalid or negative geometry', () => {
      expect(
        shouldAnchorTurnToQuestion({
          leadHeightPx: -10,
          readableViewportHeightPx: 700,
        }),
      ).toBe(false);
      expect(
        shouldAnchorTurnToQuestion({
          leadHeightPx: 80,
          readableViewportHeightPx: 100,
        }),
      ).toBe(false);
      expect(
        shouldAnchorTurnToQuestion({
          leadHeightPx: Number.NaN,
          readableViewportHeightPx: 700,
        }),
      ).toBe(false);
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
