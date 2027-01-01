import { describe, expect, it } from 'vitest';
import { queueDispatchRow, queueRowAtFront } from '../agentInputQueue';

const rows = [{ clientId: 'held', held: true }, { clientId: 'next' }];

describe('queue head across host versions', () => {
  it('skips paused rows only when the host pauses single messages', () => {
    expect(queueDispatchRow(rows, true)?.clientId).toBe('next');
    expect(queueRowAtFront(rows, 'next', true)?.clientId).toBe('next');
    expect(queueRowAtFront(rows, 'held', true)).toBeUndefined();
    expect(queueRowAtFront([{ clientId: 'held', held: true }], 'held', true)).toBeUndefined();
  });

  it('keeps the first row as the head for hosts that stop the whole queue there', () => {
    for (const flag of [false, undefined]) {
      expect(queueDispatchRow(rows, flag)?.clientId).toBe('held');
    }
    expect(queueRowAtFront(rows, 'next', false)).toBeUndefined();
    expect(queueRowAtFront(rows, 'held', false)?.clientId).toBe('held');
  });
});
