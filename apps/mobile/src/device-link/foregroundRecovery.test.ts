import { expect, it } from 'vitest';
import { focusRecoverySession, isRecoveringTaskScreen } from './foregroundRecovery';
import { DeviceLinkTopicRegistry } from './topicRegistry';

it('recovers the focused device and its task before other subscriptions without adding any new one', () => {
  const registry = new DeviceLinkTopicRegistry();
  registry.trackSubscribe('list', 'a', ['sessions']);
  registry.trackSubscribe('detail', 'z', ['sessions', 'session:a', 'session:z']);
  const previous = focusRecoverySession('a', 'a');
  const release = focusRecoverySession('z', 'z');
  try {
    previous();
    expect(isRecoveringTaskScreen()).toBe(true);
    expect(registry.deviceIds()).toEqual(['z', 'a']);
    expect(registry.snapshot()[0]!.topics).toEqual(['session:z', 'session:a', 'sessions']);
    registry.untrackSubscribe('detail', 'z', ['session:z']);
    expect(registry.snapshotDevice('z')!.topics).toEqual(['session:a', 'sessions']);
    registry.clear();
    expect(registry.deviceIds()).toEqual([]);
  } finally {
    release();
  }
  expect(isRecoveringTaskScreen()).toBe(false);
});
