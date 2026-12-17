import { describe, expect, it } from 'vitest';
import {
  evaluateMessageWindowUpdate,
  evaluateMobileAnchorVerify,
  MOBILE_ANCHOR_VERIFY_MAX_ATTEMPTS,
  MOBILE_ANCHOR_VERIFY_MAX_WAIT_ROUNDS,
  MOBILE_ANCHOR_VERIFY_TOLERANCE,
  shouldPreserveMobileHistoryBrowseIntent,
} from '@/session/messageScroll';

describe('scrollWindowModel', () => {
  it('auto-follows the initial visible window without showing a new-message chip', () => {
    expect(evaluateMessageWindowUpdate({
      previousKeys: [],
      nextKeys: ['m80', 'm81'],
      wasNearBottom: false,
    })).toEqual({
      kind: 'initial',
      anchorKey: null,
      autoFollowTarget: 'content-end',
      preserveVisibleAnchor: false,
      shouldAutoFollow: true,
      showNewMessageIndicator: false,
    });
  });

  it('auto-follows tail appends only when the user was already near bottom', () => {
    expect(evaluateMessageWindowUpdate({
      previousKeys: ['m1', 'm2'],
      nextKeys: ['m1', 'm2', 'm3'],
      wasNearBottom: true,
    })).toMatchObject({
      kind: 'appended-tail',
      autoFollowTarget: 'content-end',
      shouldAutoFollow: true,
      showNewMessageIndicator: false,
    });

    expect(evaluateMessageWindowUpdate({
      previousKeys: ['m1', 'm2'],
      nextKeys: ['m1', 'm2', 'm3'],
      wasNearBottom: false,
    })).toMatchObject({
      kind: 'appended-tail',
      autoFollowTarget: 'none',
      shouldAutoFollow: false,
      showNewMessageIndicator: true,
    });
  });

  it('preserves the current first visible key when older history is prepended', () => {
    expect(evaluateMessageWindowUpdate({
      previousKeys: ['m81', 'm82', 'm83'],
      nextKeys: ['m1', 'm2', 'm81', 'm82', 'm83'],
      wasNearBottom: true,
    })).toEqual({
      kind: 'prepended-older',
      anchorKey: 'm81',
      autoFollowTarget: 'none',
      preserveVisibleAnchor: true,
      shouldAutoFollow: false,
      showNewMessageIndicator: false,
    });
  });

  it('keeps the old anchor and still signals new tail content when both ends expand', () => {
    expect(evaluateMessageWindowUpdate({
      previousKeys: ['m81', 'm82', 'm83'],
      nextKeys: ['m1', 'm2', 'm81', 'm82', 'm83', 'm84'],
      wasNearBottom: false,
    })).toEqual({
      kind: 'expanded-both-ends',
      anchorKey: 'm81',
      autoFollowTarget: 'none',
      preserveVisibleAnchor: true,
      shouldAutoFollow: false,
      showNewMessageIndicator: true,
    });
  });

  it('treats unrelated key sets as a replacement and follows only near-bottom readers', () => {
    expect(evaluateMessageWindowUpdate({
      previousKeys: ['old-1', 'old-2'],
      nextKeys: ['new-1', 'new-2'],
      wasNearBottom: true,
    })).toMatchObject({
      kind: 'replaced',
      autoFollowTarget: 'content-end',
      preserveVisibleAnchor: false,
      shouldAutoFollow: true,
      showNewMessageIndicator: false,
    });
  });


});

describe('history browse intent', () => {
  it('rejects passive anchor offsets but allows a real user-controlled return to latest', () => {
    expect(shouldPreserveMobileHistoryBrowseIntent({
      historyBrowseIntent: true,
      userControllingScroll: false,
    })).toBe(true);
    expect(shouldPreserveMobileHistoryBrowseIntent({
      historyBrowseIntent: true,
      userControllingScroll: true,
    })).toBe(false);
    expect(shouldPreserveMobileHistoryBrowseIntent({
      historyBrowseIntent: false,
      userControllingScroll: false,
    })).toBe(false);
  });
});

describe('evaluateMobileAnchorVerify (贴底锚定校验判定)', () => {
  const anchoredMetrics = { contentHeight: 2000, offsetY: 1200, viewportHeight: 800 };
  const base = {
    attempts: 0,
    listVisible: true,
    metrics: anchoredMetrics,
    preserveVisibleContentPosition: false,
    stickToLatest: true,
    userControllingScroll: false,
    waitRounds: 0,
  };

  it('settles when the offset already reached the content end (within tolerance)', () => {
    expect(evaluateMobileAnchorVerify(base)).toBe('settled');
    expect(evaluateMobileAnchorVerify({
      ...base,
      metrics: { ...anchoredMetrics, offsetY: 1200 - MOBILE_ANCHOR_VERIFY_TOLERANCE },
    })).toBe('settled');
    expect(evaluateMobileAnchorVerify({
      ...base,
      userControllingScroll: true,
      metrics: { ...anchoredMetrics, offsetY: 1210 },
    })).toBe('wait');
    expect(evaluateMobileAnchorVerify({
      ...base,
      metrics: { ...anchoredMetrics, offsetY: 1210 },
    })).toBe('retry');
  });

  it('retries when the drop-to-bottom silently fell short of the content end', () => {
    expect(evaluateMobileAnchorVerify({
      ...base,
      metrics: { ...anchoredMetrics, offsetY: 1000 },
    })).toBe('retry');
  });

  it('never fights the user or an intentional anchor: settled once stick is released or list hidden', () => {
    expect(evaluateMobileAnchorVerify({
      ...base,
      stickToLatest: false,
      metrics: { ...anchoredMetrics, offsetY: 0 },
    })).toBe('settled');
    expect(evaluateMobileAnchorVerify({
      ...base,
      listVisible: false,
      metrics: { ...anchoredMetrics, offsetY: 0 },
    })).toBe('settled');
  });

  it('waits (without scrolling) while maintainVisibleContentPosition is still on or metrics unknown', () => {
    expect(evaluateMobileAnchorVerify({
      ...base,
      preserveVisibleContentPosition: true,
      metrics: { ...anchoredMetrics, offsetY: 0 },
    })).toBe('wait');
    expect(evaluateMobileAnchorVerify({
      ...base,
      metrics: { contentHeight: 0, offsetY: 0, viewportHeight: 0 },
    })).toBe('wait');
  });

  it('treats sub-viewport content as anchored at zero offset', () => {
    expect(evaluateMobileAnchorVerify({
      ...base,
      metrics: { contentHeight: 400, offsetY: 0, viewportHeight: 800 },
    })).toBe('settled');
  });

  it('gives up after the retry budget so an unreachable target can never spin forever', () => {
    expect(evaluateMobileAnchorVerify({
      ...base,
      attempts: MOBILE_ANCHOR_VERIFY_MAX_ATTEMPTS,
      metrics: { ...anchoredMetrics, offsetY: 1000 },
    })).toBe('give-up');
    expect(evaluateMobileAnchorVerify({
      ...base,
      attempts: MOBILE_ANCHOR_VERIFY_MAX_ATTEMPTS,
    })).toBe('settled');
  });

  it('keeps the retry budget intact while waiting on mVCP, with a separate wait cap (review P1)', () => {
    expect(evaluateMobileAnchorVerify({
      ...base,
      attempts: MOBILE_ANCHOR_VERIFY_MAX_ATTEMPTS,
      preserveVisibleContentPosition: true,
      metrics: { ...anchoredMetrics, offsetY: 0 },
    })).toBe('wait');
    expect(evaluateMobileAnchorVerify({
      ...base,
      preserveVisibleContentPosition: true,
      waitRounds: MOBILE_ANCHOR_VERIFY_MAX_WAIT_ROUNDS,
    })).toBe('give-up');
  });
});
