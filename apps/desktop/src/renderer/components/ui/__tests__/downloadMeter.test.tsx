// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  initialDownloadProgress,
  type DownloadProgress,
} from '../../../../shared/downloadProgress';
import {
  DownloadMeter,
  DownloadRing,
  downloadPercentLabel,
  formatDownloadBytes,
  formatDownloadEta,
  formatDownloadSpeed,
} from '../download-meter';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values ? `${key}(${Object.values(values).join('|')})` : key,
    i18n: { language: 'en' },
  }),
}));
afterEach(cleanup);

const MB = 1024 * 1024;
function meter(progress: Partial<DownloadProgress>, error?: string) {
  render(
    <DownloadMeter
      label="GitHub CLI"
      progress={{ ...initialDownloadProgress('downloading', 20 * MB), ...progress }}
      error={error}
    />,
  );
  return screen.getByRole('progressbar');
}

describe('DownloadMeter', () => {
  it('shows bytes, speed and time left while transferring', () => {
    const bar = meter({ loaded: 13 * MB, percent: 65, speedBps: MB, etaSeconds: 7 });
    expect(screen.getByText('65%')).toBeTruthy();
    expect(screen.getByText('downloadProgress.bytes(13 MB|20 MB)')).toBeTruthy();
    expect(screen.getByText('1.0 MB/s · downloadProgress.eta(7s)')).toBeTruthy();
    expect(bar.getAttribute('aria-valuenow')).toBe('65');
  });

  it.each([
    [{ phase: 'retrying', retryReason: 'slow', attempt: 2 }, 'downloadProgress.retry.slow'],
    [{ phase: 'retrying', attempt: 3 }, 'downloadProgress.retry.network'],
    [{ phase: 'verifying' }, 'downloadProgress.phase.verifying'],
    [{ phase: 'installing' }, 'downloadProgress.phase.installing'],
    [{ phase: 'paused' }, 'downloadProgress.phase.paused'],
  ] as const)('explains a bar that is not moving: %o', (progress, status) => {
    const bar = meter({ loaded: 18 * MB, percent: 90, speedBps: MB, ...progress });
    expect(screen.getByText(status)).toBeTruthy();
    expect(screen.queryByText(/MB\/s/)).toBeNull();
    if ('attempt' in progress)
      expect(screen.getByText(`downloadProgress.attempt(${progress.attempt})`)).toBeTruthy();
    expect(bar.getAttribute('aria-valuetext')).toContain(status);
  });

  it('replaces the status with the failure and hides a misleading percent', () => {
    meter({ phase: 'failed', loaded: 5 * MB, percent: 25 }, 'Could not reach GitHub');
    expect(screen.getByText('Could not reach GitHub')).toBeTruthy();
    expect(screen.queryByText('25%')).toBeNull();
  });
});

describe('download formatters', () => {
  it('formats sizes, speed and whole percentages', () => {
    expect(formatDownloadBytes(0)).toBe('');
    expect(formatDownloadBytes(512)).toBe('0.5 KB');
    expect(formatDownloadBytes(12.4 * MB)).toBe('12 MB');
    expect(formatDownloadBytes(1.5 * 1024 * MB)).toBe('1.5 GB');
    expect(formatDownloadSpeed(2.5 * MB)).toBe('2.5 MB/s');
    expect(
      [43.4, 99.99, 100, 120, -5, Number.NaN, null].map((value) => downloadPercentLabel(value)),
    ).toEqual([43, 99, 100, 100, 0, null, null]);
  });

  it('carries a rounded-up minute into the hour instead of showing 60 minutes', () => {
    expect([3599, 7170, 7199].map((s) => formatDownloadEta(s, 'en'))).toEqual(['1h', '2h', '2h']);
  });

  it('rounds time left to what a person can use', () => {
    expect([14, 200, 1500, 3900].map((s) => formatDownloadEta(s, 'en'))).toEqual([
      '14s',
      '3m 20s',
      '25m',
      '1h 5m',
    ]);
  });
});

describe('DownloadRing', () => {
  function ring(progress: Partial<DownloadProgress>, props: { status?: string; explainRetry?: boolean } = {}) {
    render(
      <DownloadRing
        label="Update Helper"
        progress={{ ...initialDownloadProgress('downloading', 20 * MB), ...progress }}
        {...props}
      />,
    );
    return screen.getByRole('progressbar', { name: 'Update Helper' });
  }

  it('draws the step without figures and keeps the figures for screen readers', () => {
    const el = ring({ loaded: 13 * MB, percent: 65, speedBps: MB, etaSeconds: 7 });
    expect(el.textContent).toBe('downloadProgress.phase.downloading');
    expect(el.getAttribute('aria-valuenow')).toBe('65');
    expect(el.getAttribute('aria-valuetext')).toBe(
      'downloadProgress.phase.downloading · downloadProgress.bytes(13 MB|20 MB) · 1.0 MB/s · downloadProgress.eta(7s)',
    );
  });

  it.each([
    [{ phase: 'retrying', retryReason: 'slow', attempt: 2, percent: 40 }, {}, 'downloadProgress.phase.retrying', '40'],
    [{ phase: 'retrying', retryReason: 'slow', attempt: 2, percent: 40 }, { explainRetry: true }, 'downloadProgress.retry.slow', '40'],
    [{ phase: 'installing', percent: 99.9 }, {}, 'downloadProgress.phase.installing', '100'],
    [{ phase: 'completed', percent: 100 }, { status: 'Updated' }, 'Updated', '100'],
    [{ phase: 'failed', percent: 61 }, { status: 'Update failed' }, 'Update failed', '61'],
  ] as Array<[Partial<DownloadProgress>, { status?: string; explainRetry?: boolean }, string, string]>)(
    'explains %j',
    (progress, props, words, percent) => {
      const el = ring(progress, props);
      expect(el.textContent).toBe(words);
      expect(el.getAttribute('aria-valuenow')).toBe(percent);
    },
  );
});
