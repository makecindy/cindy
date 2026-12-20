import { describe, expect, it } from 'vitest';

import { isManualSchedulerContinuation, isTeammateInboxTask } from '../sessionInbox';

const teammateSchedulerTask = {
  source: 'scheduler',
  projectDir: '/Users/me/Library/Application Support/Cindy/owners/o1/bots/bot_mia/workspace',
  workingDir: '/Users/me/Library/Application Support/Cindy/owners/o1/bots/bot_mia/workspace',
};

describe('session inbox classification', () => {
  it('recognizes composer continuations of teammate scheduler tasks', () => {
    expect(isManualSchedulerContinuation({ ...teammateSchedulerTask, lastUserMessageOrigin: '' })).toBe(true);
    expect(isTeammateInboxTask({ ...teammateSchedulerTask, lastUserMessageOrigin: '' })).toBe(false);
  });

  it('keeps every automatic input origin in the teammate inbox', () => {
    for (const origin of ['scheduler', 'goal', 'orca', 'session']) {
      expect(isManualSchedulerContinuation({ ...teammateSchedulerTask, lastUserMessageOrigin: origin })).toBe(false);
      expect(isTeammateInboxTask({ ...teammateSchedulerTask, lastUserMessageOrigin: origin })).toBe(true);
    }
  });

  it('preserves legacy scheduler rows without an origin', () => {
    expect(isManualSchedulerContinuation(teammateSchedulerTask)).toBe(false);
    expect(isTeammateInboxTask(teammateSchedulerTask)).toBe(true);
  });

  it('does not classify ordinary sessions as teammate continuations', () => {
    expect(isManualSchedulerContinuation({ source: 'desktop', lastUserMessageOrigin: '' })).toBe(false);
    expect(isTeammateInboxTask({ source: 'desktop', lastUserMessageOrigin: '' })).toBe(false);
  });
});
