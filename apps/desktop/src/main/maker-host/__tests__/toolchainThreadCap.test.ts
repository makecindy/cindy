import { describe, expect, it, vi } from 'vitest';
import { createCpuPressureReader } from '../cpu-pressure';

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => ''),
  },
}));

vi.mock('../logger-adapter.js', () => ({
  desktopMakerLogger: {
    child: () => ({
      info: vi.fn(),
      warn: vi.fn(),
    }),
  },
}));

import {
  computeToolchainThreadCapEnv,
  recommendedToolchainThreads,
  withLocalToolchainThreads,
} from '../toolchain-thread-cap';

describe('recommendedToolchainThreads', () => {
  it('gives half the cores for normal/low and a quarter for lowest', () => {
    expect(recommendedToolchainThreads('normal', 10)).toBe(5);
    expect(recommendedToolchainThreads('low', 10)).toBe(5);
    expect(recommendedToolchainThreads('lowest', 10)).toBe(3);
  });

  it('never goes below 1', () => {
    expect(recommendedToolchainThreads('lowest', 1)).toBe(1);
    expect(recommendedToolchainThreads('low', 1)).toBe(1);
  });
});

describe('computeToolchainThreadCapEnv', () => {
  it('applies the smaller budget only to new capped work and respects explicit limits', () => {
    const settings = { capToolchainThreads: true, processPriority: 'low' as const };
    const env = { MAKEFLAGS: '-j3', GOMAXPROCS: '4' };
    const normal = computeToolchainThreadCapEnv(settings, env, 36, 'darwin');
    const busy = computeToolchainThreadCapEnv(settings, env, 36, 'darwin', true);
    expect(normal.CARGO_BUILD_JOBS).toBe('18');
    expect(busy).toEqual({ VITEST_MAX_FORKS: '9', VITEST_MAX_THREADS: '9', CARGO_BUILD_JOBS: '9', RAYON_NUM_THREADS: '9' });
    expect(computeToolchainThreadCapEnv({ ...settings, capToolchainThreads: false }, {}, 36, 'darwin', true)).toEqual({});
  });

  it('requires sustained pressure and cooling, and retires the sampler when demand stops', () => {
    vi.useFakeTimers();
    try {
      let idle = 0;
      let total = 0;
      let idleDelta = 5;
      const read = vi.fn(() => ({ cores: 8, idle: idle += idleDelta, total: total += 100 }));
      const pressure = createCpuPressureReader(read);
      expect(pressure()).toBe(false);
      vi.advanceTimersByTime(2_000);
      expect(pressure()).toBe(false);
      expect(pressure()).toBe(false);
      expect(read).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(2_000);
      expect(pressure()).toBe(true);
      idleDelta = 20;
      vi.advanceTimersByTime(4_000);
      expect(pressure()).toBe(true);
      idleDelta = 30;
      vi.advanceTimersByTime(2_000);
      expect(pressure()).toBe(true);
      vi.advanceTimersByTime(2_000);
      expect(pressure()).toBe(false);
      idleDelta = 0;
      vi.advanceTimersByTime(4_000);
      expect(pressure()).toBe(true);
      vi.advanceTimersByTime(16_000);
      expect(vi.getTimerCount()).toBe(0);
      expect(pressure()).toBe(false);
      vi.advanceTimersByTime(16_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns an empty object when the cap is disabled', () => {
    expect(
      computeToolchainThreadCapEnv(
        { capToolchainThreads: false, processPriority: 'lowest' },
        {},
        10,
      ),
    ).toEqual({});
  });

  it('injects the full variable set when enabled (POSIX)', () => {
    expect(
      computeToolchainThreadCapEnv(
        { capToolchainThreads: true, processPriority: 'normal' },
        {},
        8,
        'darwin',
      ),
    ).toEqual({
      VITEST_MAX_FORKS: '4',
      VITEST_MAX_THREADS: '4',
      MAKEFLAGS: '-j4',
      CARGO_BUILD_JOBS: '4',
      GOMAXPROCS: '4',
      RAYON_NUM_THREADS: '4',
    });
  });

  it('skips MAKEFLAGS on Windows (nmake rejects GNU -j syntax)', () => {
    const out = computeToolchainThreadCapEnv(
      { capToolchainThreads: true, processPriority: 'normal' },
      {},
      8,
      'win32',
    );
    expect(out.MAKEFLAGS).toBeUndefined();
    expect(out.VITEST_MAX_FORKS).toBe('4');
    expect(out.CARGO_BUILD_JOBS).toBe('4');
    expect(out.GOMAXPROCS).toBe('4');
    expect(out.RAYON_NUM_THREADS).toBe('4');
  });

  it('never overrides variables the user already has in the base env', () => {
    const out = computeToolchainThreadCapEnv(
      { capToolchainThreads: true, processPriority: 'normal' },
      { MAKEFLAGS: '-j16', VITEST_MAX_FORKS: '9', GOMAXPROCS: '12' },
      8,
      'darwin',
    );
    expect(out).toEqual({
      VITEST_MAX_THREADS: '4',
      CARGO_BUILD_JOBS: '4',
      RAYON_NUM_THREADS: '4',
    });
  });

  it('uses the lowest-tier divisor when priority is lowest', () => {
    const out = computeToolchainThreadCapEnv(
      { capToolchainThreads: true, processPriority: 'lowest' },
      {},
      8,
      'darwin',
    );
    expect(out.VITEST_MAX_FORKS).toBe('2');
    expect(out.MAKEFLAGS).toBe('-j2');
    expect(out.GOMAXPROCS).toBe('2');
    expect(out.RAYON_NUM_THREADS).toBe('2');
  });
});

describe('withLocalToolchainThreads', () => {
  it('keeps values this computer already sets and fills in the rest', () => {
    expect(withLocalToolchainThreads({ GOMAXPROCS: '3', PATH: '/bin' }, { CARGO_BUILD_JOBS: '9' }))
      .toEqual({ CARGO_BUILD_JOBS: '9', GOMAXPROCS: '3' });
  });

  it('adds nothing while the limit is off', () => {
    expect(withLocalToolchainThreads({ GOMAXPROCS: '3' }, {})).toEqual({});
  });
});
