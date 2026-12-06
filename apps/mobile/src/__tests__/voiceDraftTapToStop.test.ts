import { describe, expect, it, vi } from 'vitest';
import { createVoiceDraftTapTracker, VOICE_DRAFT_TAP_MAX_DRIFT_PT } from '@/session/voiceDraftTapToStop';

function setup() {
  const onTap = vi.fn();
  const deferred: Array<() => void> = [];
  const tracker = createVoiceDraftTapTracker(onTap, { defer: (run) => { deferred.push(run); } });
  const flush = () => { deferred.splice(0).forEach((run) => run()); };
  return { onTap, tracker, flush };
}

describe('createVoiceDraftTapTracker', () => {
  it('treats a release without notable movement as a tap', () => {
    const { onTap, tracker, flush } = setup();
    tracker.touchStart(50, 50);
    tracker.touchMove(50 + VOICE_DRAFT_TAP_MAX_DRIFT_PT - 1, 50);
    tracker.touchEnd();
    tracker.press();
    flush();
    expect(onTap).toHaveBeenCalledTimes(1);
  });

  it('ignores the release of a drag, even when the finger comes back', () => {
    const { onTap, tracker, flush } = setup();
    tracker.touchStart(50, 50);
    tracker.touchMove(50, 50 - VOICE_DRAFT_TAP_MAX_DRIFT_PT - 5);
    tracker.touchMove(50, 50);
    // A normal release delivers onPress in the same dispatch as touchend,
    // before the deferred cleanup runs.
    tracker.touchEnd();
    tracker.press();
    flush();
    expect(onTap).not.toHaveBeenCalled();
  });

  it('lets accessibility activation stop dictation after a swipe was taken over by scrolling', () => {
    const { onTap, tracker, flush } = setup();
    tracker.touchStart(0, 0);
    tracker.touchMove(0, 80);
    // A parent scroll / system gesture cancels the touch: no onPress follows.
    tracker.touchEnd();
    flush();
    // TalkBack activation dispatches only onPress, with no touch sequence.
    tracker.press();
    expect(onTap).toHaveBeenCalledTimes(1);
  });

  it('keeps a new touch intact when the previous touch cleanup runs late', () => {
    const { onTap, tracker, flush } = setup();
    tracker.touchStart(0, 0);
    tracker.touchEnd();
    tracker.touchStart(0, 0);
    tracker.touchMove(0, 80);
    flush();
    tracker.touchEnd();
    tracker.press();
    flush();
    expect(onTap).not.toHaveBeenCalled();
  });

  it('treats accessibility activation without any touch as a tap', () => {
    const { onTap, tracker } = setup();
    tracker.press();
    expect(onTap).toHaveBeenCalledTimes(1);
  });
});
