import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => ''),
  },
}));

vi.mock('../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: {
    child: () => ({
      info: vi.fn(),
      warn: vi.fn(),
    }),
  },
}));

import { __testing } from '../maker-host/collaboration-settings-store';

describe('collaboration settings store', () => {
  it('defaults background worker auto-release to 30 idle minutes, including saved files without the key', () => {
    expect(__testing.normalize(undefined).workerIdleReleaseMinutes).toBe(30);
    expect(__testing.normalize({}).workerIdleReleaseMinutes).toBe(30);
    expect(__testing.normalize({ workerSoftLimit: 3, workerHardLimit: 6 }).workerIdleReleaseMinutes).toBe(30);
  });

  it('preserves an explicitly saved zero as the disabled value', () => {
    expect(__testing.normalize({ workerIdleReleaseMinutes: 0 }).workerIdleReleaseMinutes)
      .toBe(0);
  });
});
