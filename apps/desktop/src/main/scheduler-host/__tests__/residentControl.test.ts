import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  residentLogSnapshot,
  residentStatusSnapshot,
  setResidentSupervisorForIpc,
} from '../resident-control';
import type { ResidentSupervisor } from '../resident-supervisor';

afterEach(() => setResidentSupervisorForIpc(null));

function fakeSupervisor(overrides: Partial<ResidentSupervisor> = {}): ResidentSupervisor {
  return {
    statusFor: vi.fn(() => ({
      state: 'starting' as const,
      startedAt: null,
      restartCount: 0,
      memoryMb: null,
      lastError: null,
      pid: null,
    })),
    logTailFor: vi.fn(() => ({ lines: ['boom'], restartMarkers: [] })),
    ...overrides,
  } as unknown as ResidentSupervisor;
}

describe('resident IPC snapshots', () => {
  it('returns an explicit unknown state, not an error, when no executor is readable', () => {
    expect(residentStatusSnapshot('missing')).toMatchObject({ state: 'unknown' });
    expect(residentStatusSnapshot('missing', fakeSupervisor({
      statusFor: () => ({
        state: 'unknown',
        startedAt: null,
        restartCount: 0,
        memoryMb: null,
        lastError: null,
        pid: null,
      }),
    }))).toMatchObject({ state: 'unknown' });
  });

  it('returns an empty log instead of throwing when there is no executor', () => {
    expect(residentLogSnapshot('missing')).toEqual({ lines: [], restartMarkers: [] });
    expect(residentLogSnapshot('missing', fakeSupervisor({ logTailFor: () => null })))
      .toEqual({ lines: [], restartMarkers: [] });
  });

  it('projects a live executor through the shared mapping', () => {
    expect(residentStatusSnapshot('s1', fakeSupervisor())).toMatchObject({ state: 'starting' });
    expect(residentLogSnapshot('s1', fakeSupervisor())).toEqual({
      lines: ['boom'],
      restartMarkers: [],
    });
  });
});
