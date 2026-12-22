import { describe, expect, it } from 'vitest';

import { hasChatTaskFocusTarget } from '../chatTaskFocusIntent';

describe('hasChatTaskFocusTarget', () => {
  it('matches persisted messages, queued voice handoffs, and unsent inputs', () => {
    const snapshot = {
      messages: [{ clientId: 'msg-1' }],
      pendingQueue: [{ clientId: 'voice-task:call-1:item_1' }],
      unsentInputs: [{ item: { clientId: 'unsent-1' } }],
    };

    expect(hasChatTaskFocusTarget(snapshot, 'msg-1')).toBe(true);
    expect(hasChatTaskFocusTarget(snapshot, 'voice-task:call-1:item_1')).toBe(true);
    expect(hasChatTaskFocusTarget(snapshot, 'unsent-1')).toBe(true);
    expect(hasChatTaskFocusTarget(snapshot, 'missing-id')).toBe(false);
  });

  it('ignores hidden internal pending-queue entries that are not rendered as bubbles', () => {
    const hiddenId = 'remote-exec-bg:job-1';
    const snapshot = {
      messages: [],
      pendingQueue: [{ clientId: hiddenId }],
    };
    expect(hasChatTaskFocusTarget(snapshot, hiddenId)).toBe(false);
  });
});
