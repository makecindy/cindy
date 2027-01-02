import { afterEach, describe, expect, it } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  beginManualCompact,
  getManualCompactState,
  takeManualCompactOutcome,
} from '../manualCompactStore';

describe('manual compaction state', () => {
  afterEach(() => setDataOwnerGeneration(null));

  it('keeps the same task id on different devices apart', () => {
    setDataOwnerGeneration('device-owner');
    const local = beginManualCompact(undefined, 'same-id');
    const remote = beginManualCompact('device-1', 'same-id');
    expect([typeof local, typeof remote]).toEqual(['function', 'function']);
    expect(beginManualCompact(undefined, 'same-id')).toBeNull();

    remote!('failed');
    expect(getManualCompactState(undefined, 'same-id')).toBe('pending');
    expect(takeManualCompactOutcome('device-1', 'same-id')).toBe('failed');
    expect(takeManualCompactOutcome('device-1', 'same-id')).toBeUndefined();
    local!('success');
    expect(takeManualCompactOutcome(undefined, 'same-id')).toBe('success');
  });

  it('replaces an unread result with the next attempt and ignores the older reply', () => {
    setDataOwnerGeneration('retry-owner');
    const first = beginManualCompact(undefined, 'task')!;
    first('failed');
    const second = beginManualCompact(undefined, 'task')!;
    first('success');
    expect(getManualCompactState(undefined, 'task')).toBe('pending');
    second('nothing');
    expect(takeManualCompactOutcome(undefined, 'task')).toBe('nothing');
  });

  it('drops a reply that arrives after the user changed, even after changing back', () => {
    setDataOwnerGeneration('first-owner', 1);
    const finish = beginManualCompact(undefined, 'task')!;
    setDataOwnerGeneration('second-owner', 2);
    expect(getManualCompactState(undefined, 'task')).toBeUndefined();
    finish('success');
    expect(takeManualCompactOutcome(undefined, 'task')).toBeUndefined();
    setDataOwnerGeneration('first-owner', 3);
    expect(getManualCompactState(undefined, 'task')).toBeUndefined();
  });
});
