import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MobileUsageWidgetSnapshot } from '@cindy/maker-shared/device-link-contract';

vi.mock('../../appSessionState.js', () => ({ onAppSessionInvalidated: vi.fn() }));
vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => '/app' } }));

import {
  DESKTOP_WIDGETS_FRESHNESS_RELOAD_MS,
  DESKTOP_WIDGETS_MIN_RELOAD_MS,
  DESKTOP_WIDGETS_POLL_MS,
  DesktopWidgets,
  startDesktopWidgets,
  type DesktopWidgetStore,
} from '../desktopWidgets';
import type { QuotaOverviewBuild } from '../service';

function snapshotWith(value: string): MobileUsageWidgetSnapshot {
  return {
    version: 1, generatedAtMs: Date.now(), updatedAtMs: Date.now(), locale: 'en', moneySymbol: '$',
    sources: [{
      id: 'codex', kind: 'subscription', name: 'Codex', logo: 'codex', monogram: 'C', value, unit: '%', label: null,
      level: 'normal', fill: 0.5, reserve: false, emphasized: false, when: `${Date.now()}`, resetsAtMs: null,
    }],
    usage: { scope: 'all', days: [], daily: [] }, strings: {},
  } as MobileUsageWidgetSnapshot;
}

function harness() {
  let listener: ((build: QuotaOverviewBuild) => void) | null = null;
  let widgets: number | null = 0;
  let next: MobileUsageWidgetSnapshot | null = snapshotWith('50');
  const reloads: number[] = [];
  const files = new Map<string, string>();
  let invalidate: (() => void) | null = null;
  const release = vi.fn();
  const acquire = vi.fn(() => release);
  const controller = new DesktopWidgets({
    onSessionInvalidated: (changed) => { invalidate = changed; return () => { invalidate = null; }; },
    overview: {
      subscribe: (changed) => { listener = changed; return () => { listener = null; }; },
      acquire,
      latest: () => null,
    },
    native: {
      apply: (json) => {
        const { action } = JSON.parse(json) as { action: string };
        if (action === 'reload') reloads.push(Date.now());
        return JSON.stringify({ ok: true, dataPath: 'Library/x', widgets });
      },
    },
    dataDir: '/home/Library/x',
    snapshot: () => next,
    deviceName: () => 'Studio',
    write: (file, contents) => files.set(file, contents),
    now: Date.now,
  });
  return {
    controller, acquire, release, reloads,
    invalidate: () => invalidate?.(),
    setWidgets: (count: number | null) => { widgets = count; },
    build: (snapshot: MobileUsageWidgetSnapshot | null) => {
      next = snapshot;
      listener?.({ stale: false } as QuotaOverviewBuild);
    },
    store: () => JSON.parse(files.get(path.join('/home/Library/x', 'usage-widget-snapshot.json')) ?? 'null') as DesktopWidgetStore | null,
  };
}

beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
afterEach(() => vi.useRealTimers());

it('collects only while a widget is on the desktop and keeps an unknown answer as it was', () => {
  const h = harness();
  h.controller.start();
  expect(h.acquire).not.toHaveBeenCalled();

  h.setWidgets(1);
  vi.advanceTimersByTime(DESKTOP_WIDGETS_POLL_MS);
  expect(h.acquire).toHaveBeenCalledTimes(1);

  h.setWidgets(null);
  vi.advanceTimersByTime(DESKTOP_WIDGETS_POLL_MS);
  expect(h.release).not.toHaveBeenCalled();

  h.setWidgets(0);
  vi.advanceTimersByTime(DESKTOP_WIDGETS_POLL_MS);
  expect(h.release).toHaveBeenCalledTimes(1);
  h.controller.stop();
});

it('writes every build, reloads changes at most every few minutes and an unchanged reading before it looks stale', () => {
  const h = harness();
  h.setWidgets(1);
  h.controller.start();
  h.reloads.length = 0;

  h.build(snapshotWith('50'));
  expect(h.store()?.states.local?.snapshot.sources[0]?.value).toBe('50');
  expect(h.reloads).toHaveLength(1);

  vi.advanceTimersByTime(60_000);
  h.build(snapshotWith('50'));
  expect(h.reloads).toHaveLength(1);

  h.build(snapshotWith('48'));
  h.build(snapshotWith('47'));
  expect(h.reloads).toHaveLength(1);
  vi.advanceTimersByTime(DESKTOP_WIDGETS_MIN_RELOAD_MS);
  expect(h.reloads).toHaveLength(2);
  expect(h.store()?.states.local?.snapshot.sources[0]?.value).toBe('47');

  vi.advanceTimersByTime(DESKTOP_WIDGETS_FRESHNESS_RELOAD_MS);
  h.build(snapshotWith('47'));
  expect(h.reloads).toHaveLength(3);

  h.build(null);
  expect(h.store()?.states).toEqual({});
  h.controller.stop();
});

it('updates for a changed route but lets WidgetKit count down the same reset', () => {
  const h = harness();
  h.setWidgets(1);
  h.controller.start();
  h.reloads.length = 0;
  const snapshot = snapshotWith('50');
  const row = { ...snapshot.sources[0]!, id: 'm:team', accountCount: 2, resetsAtMs: Date.now() + 3_600_000 };
  snapshot.routing = { defaultScope: 'merged', scopes: [{ id: 'merged', label: 'Providers', sources: [row] }] };
  h.build(snapshot);
  vi.advanceTimersByTime(DESKTOP_WIDGETS_MIN_RELOAD_MS);
  row.when = '50m';
  h.build(snapshot);
  expect(h.reloads).toHaveLength(1);
  row.accountCount = 3;
  h.build(snapshot);
  expect(h.reloads).toHaveLength(2);
  h.controller.stop();
});

it('clears the old account after collection stops', () => {
  const h = harness();
  h.setWidgets(1);
  h.controller.start();
  h.build(snapshotWith('50'));
  h.setWidgets(0);
  vi.advanceTimersByTime(DESKTOP_WIDGETS_POLL_MS);
  h.invalidate();
  expect(h.store()?.states).toEqual({});
  h.controller.stop();
});

it.each([
  ['22.1.0', false],
  ['23.0.0', true],
] as const)('checks for the native addon on Darwin %s only when supported', (release, supported) => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  vi.spyOn(os, 'release').mockReturnValue(release);
  const probe = vi.spyOn(fs, 'existsSync').mockReturnValue(false);
  try {
    const overview = { subscribe: vi.fn(), acquire: vi.fn(), latest: vi.fn() };
    expect(startDesktopWidgets(overview)).toBeNull();
    expect(probe).toHaveBeenCalledTimes(supported ? 1 : 0);
  } finally {
    vi.restoreAllMocks();
  }
});

it('writes well-formed JSON when device or source names contain lone surrogates', () => {
  const listeners: Array<(build: QuotaOverviewBuild) => void> = [];
  let written = '';
  const controller = new DesktopWidgets({
    onSessionInvalidated: () => () => undefined,
    overview: {
      subscribe: (changed) => {
        listeners.push(changed);
        return () => {
          const index = listeners.indexOf(changed);
          if (index >= 0) listeners.splice(index, 1);
        };
      },
      acquire: () => () => undefined,
      latest: () => null,
    },
    native: {
      apply: () => JSON.stringify({ ok: true, dataPath: 'Library/x', widgets: 1 }),
    },
    dataDir: '/home/Library/x',
    snapshot: () => ({
      ...snapshotWith('50'),
      sources: [{ ...snapshotWith('50').sources[0]!, name: 'Provider \ud83d Name' }],
    }),
    deviceName: () => 'Studio \ude00',
    write: (_file, contents) => { written = contents; },
    now: Date.now,
  });
  controller.start();
  for (const listener of listeners) listener({ stale: false } as QuotaOverviewBuild);
  expect(written).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
  const parsed = JSON.parse(written) as DesktopWidgetStore;
  expect(parsed.computers[0]?.name).toBe('Studio \ufffd');
  expect(parsed.states.local?.snapshot.sources[0]?.name).toBe('Provider \ufffd Name');
  controller.stop();
});
