import { describe, it, expect } from 'vitest';
import {
  detectScrollAnchoringApplied,
  ANCHORING_TOLERANCE_PX,
} from '../components/chat/scrollAnchoringDetect';

describe('detectScrollAnchoringApplied', () => {
  it('returns true when scrollTop delta ≈ height delta (anchoring did its job)', () => {
    expect(
      detectScrollAnchoringApplied({
        prevScrollHeight: 5988,
        prevScrollTop: 26,
        currentScrollHeight: 11380,
        currentScrollTop: 26 + 5392,
      }),
    ).toBe(true);
  });

  it('returns true when scrollTop delta differs from height delta within tolerance', () => {
    expect(
      detectScrollAnchoringApplied({
        prevScrollHeight: 5988,
        prevScrollTop: 26,
        currentScrollHeight: 11380,
        currentScrollTop: 26 + 5392 - 30,
      }),
    ).toBe(true);
  });

  it('returns false when scrollTop did not move (anchoring did not engage)', () => {
    expect(
      detectScrollAnchoringApplied({
        prevScrollHeight: 5988,
        prevScrollTop: 26,
        currentScrollHeight: 11380,
        currentScrollTop: 26,
      }),
    ).toBe(false);
  });

  it('returns false for unrelated programmatic / user scroll between snapshot and effect', () => {
    expect(
      detectScrollAnchoringApplied({
        prevScrollHeight: 5988,
        prevScrollTop: 26,
        currentScrollHeight: 11380,
        currentScrollTop: 26 + 200,
      }),
    ).toBe(false);
  });

  it('returns false when user scrolled up (negative delta) between snapshot and effect', () => {
    expect(
      detectScrollAnchoringApplied({
        prevScrollHeight: 5988,
        prevScrollTop: 26,
        currentScrollHeight: 11380,
        currentScrollTop: 0,
      }),
    ).toBe(false);
  });

  it('returns false when content height did not grow (no prepend)', () => {
    expect(
      detectScrollAnchoringApplied({
        prevScrollHeight: 11380,
        prevScrollTop: 100,
        currentScrollHeight: 5988,
        currentScrollTop: 100,
      }),
    ).toBe(false);
  });

  it('treats exact tolerance boundary as not anchoring (strict <)', () => {
    expect(
      detectScrollAnchoringApplied({
        prevScrollHeight: 5988,
        prevScrollTop: 26,
        currentScrollHeight: 11380,
        currentScrollTop: 26 + 5392 - ANCHORING_TOLERANCE_PX,
      }),
    ).toBe(false);
  });

  it('returns true when prepend happens at scrollTop=0 with anchoring engaged', () => {
    expect(
      detectScrollAnchoringApplied({
        prevScrollHeight: 5988,
        prevScrollTop: 0,
        currentScrollHeight: 11380,
        currentScrollTop: 5392,
      }),
    ).toBe(true);
  });

  it('returns false when prepend happens at scrollTop=0 and anchoring did not engage', () => {
    expect(
      detectScrollAnchoringApplied({
        prevScrollHeight: 5988,
        prevScrollTop: 0,
        currentScrollHeight: 11380,
        currentScrollTop: 0,
      }),
    ).toBe(false);
  });
});
