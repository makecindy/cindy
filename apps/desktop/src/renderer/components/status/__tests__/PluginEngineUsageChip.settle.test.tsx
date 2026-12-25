// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  ADAPTIVE_QUOTA_TIERS,
  nextExponentialBackoffMs,
  shouldRefreshAdaptiveQuota,
} from '../../../../main/usage/adaptiveQuotaRefresh';
import { installHiddenAnimationGate } from '@/lib/hiddenAnimationGate';
import { PluginEngineUsageChip } from '../PluginEngineUsageChip';

const MINUTE = 60_000;
const timing = ADAPTIVE_QUOTA_TIERS.pluginHarness;

let hidden = false;
let owner = 0;
let start = 0;
let emitWindowHidden: (hidden: boolean) => void = () => {};
let disposeGate: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  hidden = false;
  start = Date.now();
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => (hidden ? 'hidden' : 'visible'));
  setDataOwnerGeneration(`quota-settle-${++owner}`);
});

afterEach(() => {
  cleanup();
  disposeGate?.();
  disposeGate = undefined;
  Reflect.deleteProperty(window, '__xdtHiddenAnimationGateLastHidden');
  Reflect.deleteProperty(window, '__cindyWindowHidden');
  setDataOwnerGeneration(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const elapsed = () => (Date.now() - start) / MINUTE;

function throttledEngine() {
  const engine = {
    probes: [] as number[],
    reads: [] as { at: number; args: unknown[] }[],
    running: true,
    activity: true,
    failing: false,
    hold: undefined as Promise<void> | undefined,
    used: 0,
    resetsAt: undefined as number | undefined,
  };
  let lastRefreshAt = 0;
  let backoffMs = 0;
  let backoffUntil = 0;
  let value: unknown = null;
  const read = async (...args: unknown[]) => {
    engine.reads.push({ at: elapsed(), args });
    if (engine.hold) await engine.hold;
    const now = Date.now();
    if (!shouldRefreshAdaptiveQuota({
      now, lastRefreshAt, backoffUntil, timing,
      hasActivitySinceRefresh: engine.activity,
      treatAsActive: engine.running,
      resetsAtMs: [(value as { windows?: { resetsAt?: number }[] } | null)?.windows?.[0]?.resetsAt],
    })) return value;
    engine.probes.push(elapsed());
    if (engine.failing) {
      backoffMs = nextExponentialBackoffMs(backoffMs, timing);
      backoffUntil = now + backoffMs;
      return value;
    }
    backoffMs = 0;
    backoffUntil = 0;
    lastRefreshAt = now;
    engine.activity = false;
    const reset = engine.resetsAt !== undefined && now >= engine.resetsAt;
    value = {
      updatedAt: now,
      windows: [{
        label: 'Gemini',
        remainingPercent: reset ? 100 : 90 - engine.used,
        ...(engine.resetsAt !== undefined && !reset ? { resetsAt: engine.resetsAt } : {}),
      }],
    };
    return value;
  };
  return { engine, read };
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

async function setVisibility(nextHidden: boolean) {
  hidden = nextHidden;
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  await advance(0);
}

async function setWindowHidden(nextHidden: boolean) {
  await act(async () => { emitWindowHidden(nextHidden); });
  await advance(0);
}

type ChipProps = Partial<React.ComponentProps<typeof PluginEngineUsageChip>>;

async function setup(props: ChipProps = {}) {
  const { engine, read } = throttledEngine();
  const i18n = createInstance();
  await i18n.init({
    lng: 'en',
    resources: { en: { translation: {
      'todaySpend.claude.windowSegment': '{{label}} {{remaining}}',
      'quotaCard.usageTitle': 'Usage',
      'providerShare.insights.updated': 'Updated {{time}}',
    } } },
  });
  vi.stubGlobal('electronAPI', {
    maker: { getPluginEngineUsage: read },
    deviceLink: { invoke: read },
    onWindowHiddenChange: (listener: (hidden: boolean) => void) => {
      emitWindowHidden = listener;
      return () => { emitWindowHidden = () => {}; };
    },
  });
  disposeGate = installHiddenAnimationGate();
  let current: ChipProps = { running: true, sessionId: 'task-a', ...props };
  const element = () => (
    <I18nextProvider i18n={i18n}>
      <PluginEngineUsageChip key={current.sessionId} engineKey="agy:agy" deviceId={null} running {...current} />
    </I18nextProvider>
  );
  let view = render(element());
  await advance(0);
  const update = async (next: ChipProps) => {
    current = { ...current, ...next };
    view.rerender(element());
    await advance(0);
  };
  return {
    engine,
    update,
    unmount: () => view.unmount(),
    remount: async (next: ChipProps = {}) => {
      current = { ...current, ...next };
      view = render(element());
      await advance(0);
    },
    work: async (minutes: number) => {
      const from = engine.used;
      const steps = Math.round(minutes * 12);
      for (let step = 1; step <= steps; step++) {
        engine.used = from + (step * minutes * 2) / steps;
        await advance(5_000);
      }
    },
    finish: async () => {
      engine.running = false;
      engine.activity = true;
      await update({ running: false });
    },
    begin: async () => {
      engine.running = true;
      engine.activity = true;
      await update({ running: true });
    },
  };
}

const chipText = () => screen.getByTestId('task-usage-trigger').textContent;
const readsBetween = (engine: { reads: { at: number }[] }, from: number, to: number) =>
  engine.reads.filter(({ at }) => at > from && at <= to).length;

describe('PluginEngineUsageChip settles the quota after a polled run', () => {
  it.each([[0.5, '89%'], [2, '86%'], [5, '80%'], [7, '76%'], [10, '70%']])(
    'shows the final quota of a %s-minute run and then goes quiet',
    async (minutes, expected) => {
      const chip = await setup();
      await chip.work(minutes);
      await chip.finish();
      await advance(5 * MINUTE);
      expect(chipText()).toBe(`Gemini ${expected}`);
      const { length } = chip.engine.reads;
      expect(readsBetween(chip.engine, minutes, minutes + 5)).toBeLessThanOrEqual(2);
      expect(chip.engine.probes.filter(at => at >= minutes)).toHaveLength(1);
      await advance(90 * MINUTE);
      expect(chip.engine.reads).toHaveLength(length);
      expect(chip.engine.reads.every(({ args }) => JSON.stringify(args) === '["agy:agy",{"sessionId":"task-a"}]')).toBe(true);
    },
  );

  it('waits for visibility when hidden at the due time and reads once on return', async () => {
    const chip = await setup();
    await chip.work(5);
    await chip.finish();
    await advance(MINUTE + 100);
    await setVisibility(true);
    const { length } = chip.engine.reads;
    await advance(20 * MINUTE);
    expect(chip.engine.reads).toHaveLength(length);
    await setVisibility(false);
    expect(chipText()).toBe('Gemini 80%');
    await advance(30 * MINUTE);
    expect(chip.engine.reads).toHaveLength(length + 1);
  });

  it('keeps the settling read after a return to the window before it is due', async () => {
    const chip = await setup();
    await chip.work(5);
    await chip.finish();
    await advance(MINUTE + 100);
    await setVisibility(true);
    await setVisibility(false);
    await advance(4 * MINUTE);
    expect(chipText()).toBe('Gemini 80%');
    const { length } = chip.engine.reads;
    await advance(30 * MINUTE);
    expect(chip.engine.reads).toHaveLength(length);
  });

  it('stops with the view and settles when the task is opened again, including a run that ended meanwhile', async () => {
    const chip = await setup();
    await chip.work(4);
    chip.unmount();
    chip.engine.used = 10;
    chip.engine.running = false;
    chip.engine.activity = true;
    const { length } = chip.engine.reads;
    await advance(MINUTE);
    expect(chip.engine.reads).toHaveLength(length);
    await chip.remount({ running: false });
    await advance(5 * MINUTE);
    expect(chipText()).toBe('Gemini 80%');
    const settled = chip.engine.reads.length;
    await advance(30 * MINUTE);
    expect(chip.engine.reads).toHaveLength(settled);
    chip.unmount();
    await chip.remount();
    await advance(30 * MINUTE);
    expect(chip.engine.reads).toHaveLength(settled + 1);
  });

  it('does not carry the settling read to another task or another account owner', async () => {
    const chip = await setup();
    await chip.work(5);
    await chip.finish();
    await advance(MINUTE + 100);
    let from = chip.engine.reads.length;
    await chip.update({ sessionId: 'task-b' });
    await advance(10 * MINUTE);
    expect(chip.engine.reads.slice(from).map(({ args }) => args[1])).toEqual([{ sessionId: 'task-b' }]);
    from = chip.engine.reads.length;
    setDataOwnerGeneration(`quota-settle-${++owner}`);
    await chip.update({});
    await advance(10 * MINUTE);
    expect(chip.engine.reads).toHaveLength(from + 1);
  });

  it('lets a new run replace the pending settling read and settles that run once', async () => {
    const chip = await setup();
    await chip.work(5);
    await chip.finish();
    await advance(2 * MINUTE);
    await chip.begin();
    await chip.work(4);
    await chip.finish();
    const end = elapsed();
    await advance(5 * MINUTE);
    expect(chipText()).toBe('Gemini 72%');
    expect(readsBetween(chip.engine, end, end + 5)).toBeLessThanOrEqual(2);
    const { length } = chip.engine.reads;
    await advance(30 * MINUTE);
    expect(chip.engine.reads).toHaveLength(length);
  });

  it('still reads at the reset time before and after the settling read', async () => {
    for (const resetMinute of [7.5, 20]) {
      const chip = await setup({ sessionId: `reset-${resetMinute}` });
      const base = Date.now();
      chip.engine.resetsAt = base + resetMinute * MINUTE;
      await chip.work(5);
      await chip.finish();
      await advance(resetMinute * MINUTE - (Date.now() - base) + 2 * MINUTE);
      expect(chipText()).toBe('Gemini 100%');
      await advance(4 * MINUTE);
      const { length } = chip.engine.reads;
      await advance(30 * MINUTE);
      expect(chip.engine.reads).toHaveLength(length);
      chip.unmount();
    }
  });

  it('leaves the failure backoff alone and does not keep retrying', async () => {
    const chip = await setup();
    await chip.work(5);
    chip.engine.failing = true;
    await chip.work(2);
    expect(chip.engine.probes.at(-1)).toBeCloseTo(6, 1);
    const failedProbes = chip.engine.probes.length;
    await chip.finish();
    await advance(3 * MINUTE);
    expect(chip.engine.probes).toHaveLength(failedProbes);
    await advance(2 * MINUTE);
    const { length } = chip.engine.reads;
    await advance(60 * MINUTE);
    expect(chip.engine.reads).toHaveLength(length);
  });

  it.each<[string, ChipProps]>([
    ['another engine', { engineKey: 'other:dsh' }],
    ['another computer', { deviceId: 'computer-a' }],
    ['a borrowed engine', { hosted: true }],
    ['a task controlled on another computer', { hostedForDeviceId: 'computer-a' }],
    ['a task that was never seen running', { running: false }],
  ])('adds no settling read for %s', async (_case, props) => {
    const chip = await setup(props);
    await advance(5 * MINUTE);
    await chip.finish();
    const { length } = chip.engine.reads;
    await advance(30 * MINUTE);
    expect(chip.engine.reads).toHaveLength(length);
  });
});

describe('PluginEngineUsageChip while the native window is hidden and the document stays visible', () => {
  it('keeps the original minute deadline when restoring a running task remounted with a cached miss', async () => {
    await setVisibility(true);
    const chip = await setup();
    const read = vi.fn().mockResolvedValue(null);
    window.electronAPI.maker.getPluginEngineUsage = read;
    await setVisibility(false);
    await advance(1_000);
    await chip.update({ sessionId: 'task-b' });
    await advance(1_000);
    await chip.update({ sessionId: 'task-a' });
    expect(read).toHaveBeenCalledTimes(2);
    await setWindowHidden(true);
    await advance(3_000);
    await setWindowHidden(false);
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await advance(MINUTE - 5_001);
    expect(read).toHaveBeenCalledTimes(2);
    await advance(2);
    expect(read.mock.calls).toEqual(['task-a', 'task-b', 'task-a'].map(sessionId => ['agy:agy', { sessionId }]));
  });

  it('allows focus to refresh a remounted successful task when its original minute expires', async () => {
    const chip = await setup();
    await advance(1_000);
    await chip.update({ sessionId: 'task-b' });
    await advance(1_000);
    await chip.update({ sessionId: 'task-a' });
    await advance(MINUTE - 2_000);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(chip.engine.reads.map(({ args }) => args[1])).toEqual([
      { sessionId: 'task-a' }, { sessionId: 'task-b' }, { sessionId: 'task-a' },
    ]);
  });

  it('starts before the first native signal and keeps the minute interval across quick restores after a missing result', async () => {
    const chip = await setup();
    expect(chip.engine.reads).toHaveLength(1);
    const read = vi.fn().mockResolvedValue(null);
    window.electronAPI.maker.getPluginEngineUsage = read;
    await setWindowHidden(false);
    await advance(MINUTE - 1);
    expect(read).not.toHaveBeenCalled();
    await advance(100);
    expect(read).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 3; i++) {
      await setWindowHidden(true);
      await advance(2_000);
      await setWindowHidden(false);
    }
    await advance(53_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(chipText()).toContain('Gemini 90%');
    expect(chipText()).toContain('Updated ');
    await advance(1_100);
    expect(read.mock.calls).toEqual(Array(2).fill(['agy:agy', { sessionId: 'task-a' }]));
  });

  it('keeps the single settling deadline across quick native restores after a hidden finish', async () => {
    const chip = await setup();
    await setWindowHidden(true);
    await chip.work(0.5);
    await chip.finish();
    await advance(MINUTE);
    expect(chip.engine.reads).toHaveLength(1);
    await setWindowHidden(false);
    expect(chip.engine.reads).toHaveLength(2);
    for (let i = 0; i < 2; i++) {
      await setWindowHidden(true);
      await advance(1_000);
      await setWindowHidden(false);
      await act(async () => { window.dispatchEvent(new Event('focus')); });
    }
    await advance(3 * MINUTE - 2_001);
    expect(chip.engine.reads).toHaveLength(2);
    await advance(100);
    expect(chipText()).toBe('Gemini 89%');
    await advance(30 * MINUTE);
    expect(chip.engine.reads).toHaveLength(3);
  });

  it('does not queue a read for late focus after restore completed the overdue settling read', async () => {
    const chip = await setup();
    await chip.work(0.5);
    await chip.finish();
    await advance(MINUTE);
    await setWindowHidden(true);
    await advance(5 * MINUTE);
    expect(chip.engine.reads).toHaveLength(2);
    await setWindowHidden(false);
    expect(chipText()).toBe('Gemini 89%');
    expect(chip.engine.reads).toHaveLength(3);
    await advance(100);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await advance(30 * MINUTE);
    expect(chip.engine.reads).toHaveLength(3);
  });

  it('resumes a new run started in the tray before the previous settling deadline', async () => {
    const chip = await setup();
    await chip.finish();
    await advance(MINUTE + 100);
    expect(chip.engine.reads).toHaveLength(2);
    await setWindowHidden(true);
    await chip.begin();
    await advance(MINUTE + 100);
    expect(chip.engine.reads).toHaveLength(2);
    await setWindowHidden(false);
    expect(chip.engine.reads).toHaveLength(3);
    await advance(MINUTE + 100);
    expect(chip.engine.reads).toHaveLength(4);
    await setWindowHidden(true);
    chip.unmount();
    await setWindowHidden(false);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await advance(10 * MINUTE);
    expect(chip.engine.reads).toHaveLength(4);
  });

  it('isolates a late read and a hidden run from the next owner of the same task', async () => {
    const chip = await setup();
    const late = Promise.withResolvers<void>();
    chip.engine.hold = late.promise;
    await advance(MINUTE + 100);
    expect(chip.engine.reads).toHaveLength(2);
    await setWindowHidden(true);
    await chip.finish();
    chip.unmount();
    setDataOwnerGeneration(`quota-settle-${++owner}`);
    await chip.remount();
    await advance(5 * MINUTE);
    await act(async () => { late.resolve(); });
    expect(screen.queryByTestId('task-usage-trigger')).toBeNull();
    expect(chip.engine.reads).toHaveLength(2);
    chip.engine.hold = undefined;
    chip.engine.used = 24;
    chip.engine.activity = true;
    await advance(3 * MINUTE);
    await setWindowHidden(false);
    expect(chipText()).toBe('Gemini 66%');
    await advance(10 * MINUTE);
    expect(chip.engine.reads).toHaveLength(3);
  });

  it('stops the minute loop when minimized and reads once on restore, with focus arriving in either order', async () => {
    for (const focusFirst of [true, false]) {
      const chip = await setup({ sessionId: `restore-${focusFirst}` });
      await chip.work(2);
      const { length } = chip.engine.reads;
      await setWindowHidden(true);
      expect(document.hidden).toBe(false);
      await advance(10 * MINUTE);
      expect(chip.engine.reads).toHaveLength(length);
      await act(async () => {
        if (focusFirst) window.dispatchEvent(new Event('focus'));
        emitWindowHidden(false);
        if (!focusFirst) window.dispatchEvent(new Event('focus'));
      });
      await advance(0);
      expect(chip.engine.reads).toHaveLength(length + 1);
      await advance(MINUTE + 100);
      expect(chip.engine.reads).toHaveLength(length + 2);
      chip.unmount();
    }
  });

  it('settles once when a whole run was hidden and restore returns cached quota', async () => {
    const chip = await setup({ running: false });
    expect(chipText()).toBe('Gemini 90%');
    await setWindowHidden(true);
    await advance(MINUTE);
    await chip.begin();
    await advance(10_000);
    chip.engine.used = 2;
    await chip.finish();
    expect(chip.engine.reads).toHaveLength(1);

    await setWindowHidden(false);
    expect(chip.engine.reads).toHaveLength(2);
    expect(chip.engine.probes).toHaveLength(1);
    expect(chipText()).toBe('Gemini 90%');
    await advance(3 * MINUTE - 1);
    expect(chip.engine.reads).toHaveLength(2);
    await advance(100);
    expect(chipText()).toBe('Gemini 88%');
    expect(chip.engine.probes).toHaveLength(2);
    await advance(90 * MINUTE);
    expect(chip.engine.reads).toHaveLength(3);
  });

  it('settles a run that ended while the window was hidden once it is restored', async () => {
    const chip = await setup();
    await chip.work(4);
    await setWindowHidden(true);
    await chip.work(1);
    const { length } = chip.engine.reads;
    await chip.finish();
    await advance(MINUTE);
    expect(chip.engine.reads).toHaveLength(length);
    await setWindowHidden(false);
    expect(chip.engine.reads).toHaveLength(length + 1);
    await advance(5 * MINUTE);
    expect(chipText()).toBe('Gemini 80%');
    expect(chip.engine.reads).toHaveLength(length + 2);
    await advance(90 * MINUTE);
    expect(chip.engine.reads).toHaveLength(length + 2);
  });

  it('holds the settling read that falls due while hidden and performs it once on restore', async () => {
    const chip = await setup();
    await chip.work(5);
    await chip.finish();
    await advance(MINUTE + 100);
    const { length } = chip.engine.reads;
    await setWindowHidden(true);
    await advance(20 * MINUTE);
    expect(chip.engine.reads).toHaveLength(length);
    await setWindowHidden(false);
    expect(chipText()).toBe('Gemini 80%');
    await advance(30 * MINUTE);
    expect(chip.engine.reads).toHaveLength(length + 1);
  });

  it('keeps a reading that returns while hidden without scheduling more until restore', async () => {
    const chip = await setup();
    await chip.work(2);
    const gate = Promise.withResolvers<void>();
    chip.engine.hold = gate.promise;
    await advance(MINUTE + 100);
    const { length } = chip.engine.reads;
    await setWindowHidden(true);
    chip.engine.used = 10;
    await chip.finish();
    chip.engine.hold = undefined;
    await act(async () => { gate.resolve(); });
    await advance(10 * MINUTE);
    expect(chip.engine.reads).toHaveLength(length);
    await setWindowHidden(false);
    await advance(5 * MINUTE);
    expect(chipText()).toBe('Gemini 80%');
    expect(chip.engine.reads).toHaveLength(length + 2);
    await advance(30 * MINUTE);
    expect(chip.engine.reads).toHaveLength(length + 2);
  });

  it('does not read for a view that was closed or switched while the window was hidden', async () => {
    const chip = await setup();
    await chip.work(2);
    await setWindowHidden(true);
    const { length } = chip.engine.reads;
    await chip.update({ sessionId: 'task-b' });
    await advance(5 * MINUTE);
    expect(chip.engine.reads).toHaveLength(length);
    await setWindowHidden(false);
    expect(chip.engine.reads.slice(length).map(({ args }) => args[1])).toEqual([{ sessionId: 'task-b' }]);
    await setWindowHidden(true);
    chip.unmount();
    await setWindowHidden(false);
    await advance(10 * MINUTE);
    expect(chip.engine.reads).toHaveLength(length + 1);
  });

  it('keeps reading while visible without focus', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const chip = await setup();
    await act(async () => { window.dispatchEvent(new Event('blur')); });
    await chip.work(5);
    expect(readsBetween(chip.engine, 0, 5)).toBeGreaterThanOrEqual(4);
    await chip.finish();
    await advance(5 * MINUTE);
    expect(chipText()).toBe('Gemini 80%');
  });
});
