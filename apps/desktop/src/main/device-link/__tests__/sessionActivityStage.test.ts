import { describe, expect, it, vi } from 'vitest';
import { SessionActivityPushStage } from '../sessionActivityStage';

describe('SessionActivityPushStage capacity eviction', () => {
  it('evicts the stalest session, not one that just received a newer state', () => {
    const delivered: string[] = [];
    const stage = new SessionActivityPushStage(
      2,
      1000,
      () => false,
      () => true,
      (key) => { delivered.push(key); },
      vi.fn(),
    );
    try {
      stage.enqueue('a', { payload: 'a-running' });
      stage.enqueue('b', { payload: 'b-running' });
      stage.enqueue('a', { payload: 'a-completed' });
      stage.enqueue('c', { payload: 'c-running' });

      expect(stage.size).toBe(2);
      expect(stage.hasItem((item) => item.payload === 'a-completed')).toBe(true);
      expect(stage.hasItem((item) => item.payload === 'c-running')).toBe(true);
      expect(stage.hasItem((item) => item.payload === 'b-running')).toBe(false);
    } finally {
      stage.dispose();
    }
  });
});
