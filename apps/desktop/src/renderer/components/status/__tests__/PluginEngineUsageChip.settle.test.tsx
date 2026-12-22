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
import { PluginEngineUsageChip } from '../PluginEngineUsageChip';

const MINUTE = 60_000;
const timing = ADAPTIVE_QUOTA_TIERS.pluginHarness;

let hidden = false;
let owner = 0;
let start = 0;

beforeEach(() => {
  vi.useFakeTimers();
  hidden = false;
  start = Date.now();
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  setDataOwnerGeneration(`quota-settle-${++owner}`);
});

afterEach(() => {
  cleanup();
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
    used: 0,
    resetsAt: undefined as number | undefined,
  };
  let lastRefreshAt = 0;
  let backoffMs = 0;
  let backoffUntil = 0;
  let value: unknown = null;
  const read = async (...args: unknown[]) => {
    engine.reads.push({ at: elapsed(), args });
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

type ChipProps = Partial<React.ComponentProps<typeof PluginEngineUsageChip>>;

async function setup(props: ChipProps = {}) {
  const { engine, read } = throttledEngine();
  const i18n = createInstance();
  await i18n.init({
    lng: 'en',
    resources: { en: { translation: {
      'todaySpend.claude.windowSegment': '{{label}} {{remaining}}',
      'quotaCard.usageTitle': 'Usage',
    } } },
  });
  vi.stubGlobal('electronAPI', { maker: { getPluginEngineUsage: read }, deviceLink: { invoke: read } });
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
