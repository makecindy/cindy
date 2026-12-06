import { describe, expect, it, vi } from 'vitest';
import { createVoiceDraftTapTracker, VOICE_DRAFT_TAP_MAX_DRIFT_PT } from '@/session/voiceDraftTapToStop';

describe('createVoiceDraftTapTracker', () => {
  it('treats a press without notable movement as a tap', () => {
    const onTap = vi.fn();
    const tracker = createVoiceDraftTapTracker(onTap);
    tracker.pressIn(50, 50);
    tracker.move(50 + VOICE_DRAFT_TAP_MAX_DRIFT_PT - 1, 50);
    tracker.press();
    expect(onTap).toHaveBeenCalledTimes(1);
  });

  it('ignores the release of a drag, even when the finger comes back', () => {
    const onTap = vi.fn();
    const tracker = createVoiceDraftTapTracker(onTap);
    tracker.pressIn(50, 50);
    tracker.move(50, 50 - VOICE_DRAFT_TAP_MAX_DRIFT_PT - 5);
    tracker.move(50, 50);
    tracker.press();
    expect(onTap).not.toHaveBeenCalled();
  });

  it('starts fresh on the next press after a drag', () => {
    const onTap = vi.fn();
    const tracker = createVoiceDraftTapTracker(onTap);
    tracker.pressIn(0, 0);
    tracker.move(0, 80);
    tracker.press();
    tracker.pressIn(0, 0);
    tracker.press();
    expect(onTap).toHaveBeenCalledTimes(1);
  });

  it('treats accessibility activation without a touch-down as a tap', () => {
    const onTap = vi.fn();
    createVoiceDraftTapTracker(onTap).press();
    expect(onTap).toHaveBeenCalledTimes(1);
  });
});
