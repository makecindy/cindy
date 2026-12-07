import { describe, expect, it } from 'vitest';

import {
  UNKNOWN_RESIDENT_EXECUTOR,
  projectResidentExecutorStatus,
} from '../residentExecutor';

describe('projectResidentExecutorStatus', () => {
  it.each([
    ['starting', 'starting'],
    ['ready', 'running'],
    ['busy', 'running'],
    ['backoff', 'restarting'],
    ['circuit_open', 'circuit_open'],
    ['stopping', 'stopping'],
    ['stopped', 'stopped'],
    ['completed', 'ended'],
    ['failed', 'unresponsive'],
  ])('maps the internal state %s to %s', (internal, visible) => {
    expect(projectResidentExecutorStatus({
      state: internal,
      startedAt: 10,
      restartCount: 2,
      memoryMb: 12.6,
      lastError: 'boom',
      pid: 42,
    }).state).toBe(visible);
  });

  it('keeps unknown for a missing or unrecognised executor instead of guessing', () => {
    expect(projectResidentExecutorStatus(null)).toEqual(UNKNOWN_RESIDENT_EXECUTOR);
    expect(projectResidentExecutorStatus(undefined)).toEqual(UNKNOWN_RESIDENT_EXECUTOR);
    expect(projectResidentExecutorStatus({ state: 'unknown' }).state).toBe('unknown');
    expect(projectResidentExecutorStatus({ state: 'future-state' }).state).toBe('unknown');
  });

  it('normalises optional readings without inventing values', () => {
    expect(projectResidentExecutorStatus({
      state: 'ready',
      startedAt: null,
      restartCount: Number.NaN,
      memoryMb: null,
      lastError: '',
      pid: null,
    })).toMatchObject({
      startedAt: null,
      restartCount: 0,
      memoryMb: null,
      lastError: null,
      pid: null,
    });
  });
});
