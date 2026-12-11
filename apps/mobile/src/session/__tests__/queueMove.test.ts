import { describe, expect, it, vi } from 'vitest';
import type { InputProjection } from '@/session/types';
import { moveQueuedInput } from '@/session/queueMove';

const projection = { sessionId: 's1' } as unknown as InputProjection;
const visibleQueue = ['a', 'b', 'c'].map((clientId) => ({ clientId }));

describe('moveQueuedInput', () => {
  it('sends the raw index for old hosts together with the visible neighbour being crossed', async () => {
    const input = { move: vi.fn().mockResolvedValue(projection), getProjection: vi.fn() };

    await moveQueuedInput(input, 's1', 'a', { rawTargetIndex: 4, visibleQueue, visibleTargetIndex: 2 });
    await moveQueuedInput(input, 's1', 'c', { rawTargetIndex: 1, visibleQueue, visibleTargetIndex: 1 });

    expect(input.move.mock.calls).toEqual([
      ['s1', 'a', 4, { afterClientId: 'b' }],
      ['s1', 'c', 1, { beforeClientId: 'b' }],
    ]);
    expect(input.getProjection).not.toHaveBeenCalled();
  });

  it('reloads the queue instead of failing when the host no longer has the neighbour', async () => {
    const input = {
      move: vi.fn().mockRejectedValue(new Error('[PRECONDITION_FAILED] QUEUE_MOVE_ANCHOR_STALE: b is no longer queued')),
      getProjection: vi.fn().mockResolvedValue(projection),
    };

    await expect(moveQueuedInput(input, 's1', 'a', { rawTargetIndex: 2, visibleQueue, visibleTargetIndex: 2 }))
      .resolves.toBe(projection);
    expect(input.getProjection).toHaveBeenCalledWith('s1');
  });

  it('surfaces other host errors unchanged', async () => {
    const error = new Error('[PRECONDITION_FAILED] REMOTE_OPTIMISTIC_INPUT_CLEARED');
    const input = { move: vi.fn().mockRejectedValue(error), getProjection: vi.fn() };

    await expect(moveQueuedInput(input, 's1', 'a', { rawTargetIndex: 2, visibleQueue, visibleTargetIndex: 2 }))
      .rejects.toBe(error);
    expect(input.getProjection).not.toHaveBeenCalled();
  });
});
