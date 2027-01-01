import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { AgentIslandLayoutPreference } from '../geometry.js';

const mocks = vi.hoisted(() => ({
  userDataPath: '',
}));

vi.mock('electron', () => ({
  app: {
    getPath: () => mocks.userDataPath,
  },
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn: vi.fn() }),
}));

function settingsFilePath(): string {
  return path.join(mocks.userDataPath, 'agent-island-layout-settings.json');
}

beforeEach(() => {
  mocks.userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-agent-island-layout-'));
  vi.resetModules();
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(mocks.userDataPath, { recursive: true, force: true });
});

it('reads the legacy displays-only format without creating detached preferences', async () => {
  fs.writeFileSync(
    settingsFilePath(),
    JSON.stringify({
      displays: {
        7: {
          compactContentWidth: 420,
          displayName: 'Mi Monitor',
        },
      },
    }),
  );
  const store = await import('../layoutPreferenceStore.js');

  expect(store.readAgentIslandLayoutPreferences().get(7)).toEqual({
    compactContentWidth: 420,
    displayName: 'Mi Monitor',
    displayBounds: undefined,
  });
  expect(store.readAgentIslandDetachedLayoutPreferences()).toEqual([]);
});

it('preserves detached preferences during a single-display write', async () => {
  fs.writeFileSync(
    settingsFilePath(),
    JSON.stringify({
      displays: {
        1: { compactContentWidth: 300 },
      },
      detachedDisplays: [
        {
          compactContentWidth: 500,
          centerXRatio: 0.25,
          displayName: 'Mi Monitor',
          displayInternal: false,
          displayBounds: { x: 1728, y: 0, width: 1512, height: 982 },
        },
      ],
    }),
  );
  const store = await import('../layoutPreferenceStore.js');

  store.writeAgentIslandLayoutPreference(1, { compactContentWidth: 320 });

  const persisted = JSON.parse(fs.readFileSync(settingsFilePath(), 'utf-8')) as {
    displays: Record<string, AgentIslandLayoutPreference>;
    detachedDisplays: AgentIslandLayoutPreference[];
  };
  expect(persisted.displays['1']).toEqual({ compactContentWidth: 320 });
  expect(persisted.detachedDisplays).toEqual([
    expect.objectContaining({
      compactContentWidth: 500,
      displayName: 'Mi Monitor',
    }),
  ]);
});

it('round-trips a complete active and detached preference snapshot', async () => {
  const store = await import('../layoutPreferenceStore.js');
  store.writeAgentIslandLayoutPreferences(
    new Map<number, AgentIslandLayoutPreference>([
      [
        2,
        {
          compactContentWidth: 300,
          displayName: 'Built-in Retina Display',
          displayInternal: true,
        },
      ],
    ]),
    [
      {
        compactContentWidth: 500,
        displayName: 'Mi Monitor',
        displayInternal: false,
      },
    ],
  );
  vi.resetModules();
  const reloaded = await import('../layoutPreferenceStore.js');

  expect(reloaded.readAgentIslandLayoutPreferences().get(2)).toEqual(
    expect.objectContaining({
      compactContentWidth: 300,
      displayName: 'Built-in Retina Display',
    }),
  );
  expect(reloaded.readAgentIslandDetachedLayoutPreferences()).toEqual([
    expect.objectContaining({
      compactContentWidth: 500,
      displayName: 'Mi Monitor',
    }),
  ]);
});

function failReadsOfSettingsFile(code: string) {
  const original = fs.readFileSync as (...args: unknown[]) => unknown;
  let failing = true;
  vi.spyOn(fs, 'readFileSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
    if (failing && target === settingsFilePath()) throw Object.assign(new Error(`${code}: simulated`), { code });
    return original(target, ...rest);
  }) as never);
  return { recover: () => { failing = false; } };
}

const savedLayout = JSON.stringify({
  displays: { 1: { compactContentWidth: 300 }, 2: { compactContentWidth: 410 } },
  detachedDisplays: [],
});

it.each(['EBUSY', 'EPERM', 'EACCES'])('keeps the layout file when reading it fails with %s', async (code) => {
  fs.writeFileSync(settingsFilePath(), savedLayout);
  failReadsOfSettingsFile(code);
  const store = await import('../layoutPreferenceStore.js');

  expect(store.readAgentIslandLayoutPreferences().size).toBe(0);
  vi.restoreAllMocks();
  expect(fs.readFileSync(settingsFilePath(), 'utf-8')).toBe(savedLayout);
});

it('refuses a single-display write while the file is still unreadable and leaves it untouched', async () => {
  fs.writeFileSync(settingsFilePath(), savedLayout);
  failReadsOfSettingsFile('EBUSY');
  const store = await import('../layoutPreferenceStore.js');
  store.readAgentIslandLayoutPreferences();

  expect(() => store.writeAgentIslandLayoutPreference(1, { compactContentWidth: 320 })).toThrow(/unreadable/);
  vi.restoreAllMocks();
  expect(fs.readFileSync(settingsFilePath(), 'utf-8')).toBe(savedLayout);
});

it('refuses a write that is the first use of an unreadable file', async () => {
  fs.writeFileSync(settingsFilePath(), savedLayout);
  failReadsOfSettingsFile('EBUSY');
  const store = await import('../layoutPreferenceStore.js');

  expect(() => store.writeAgentIslandLayoutPreference(1, { compactContentWidth: 320 })).toThrow(/unreadable/);
  expect(() => store.writeAgentIslandLayoutPreferences(new Map(), [])).toThrow(/unreadable/);
  vi.restoreAllMocks();
  expect(fs.readFileSync(settingsFilePath(), 'utf-8')).toBe(savedLayout);
});

it('merges a single-display write into the real file once it can be read again', async () => {
  fs.writeFileSync(settingsFilePath(), savedLayout);
  const failure = failReadsOfSettingsFile('EPERM');
  const store = await import('../layoutPreferenceStore.js');
  store.readAgentIslandLayoutPreferences();
  failure.recover();

  store.writeAgentIslandLayoutPreference(1, { compactContentWidth: 320 });

  const persisted = JSON.parse(fs.readFileSync(settingsFilePath(), 'utf-8')) as {
    displays: Record<string, AgentIslandLayoutPreference>;
  };
  expect(persisted.displays['1']).toEqual({ compactContentWidth: 320 });
  expect(persisted.displays['2']).toEqual({ compactContentWidth: 410 });
});

it('refuses to replace the whole file from preferences that were read while it was unreadable', async () => {
  fs.writeFileSync(settingsFilePath(), savedLayout);
  const failure = failReadsOfSettingsFile('EACCES');
  const store = await import('../layoutPreferenceStore.js');
  const stalePreferences = store.readAgentIslandLayoutPreferences();
  failure.recover();

  expect(() => store.writeAgentIslandLayoutPreferences(stalePreferences, [])).toThrow(/refusing to replace/);
  expect(fs.readFileSync(settingsFilePath(), 'utf-8')).toBe(savedLayout);
});

it('announces that the layout can be read again, and then lets the whole file be replaced', async () => {
  vi.useFakeTimers();
  try {
    fs.writeFileSync(settingsFilePath(), savedLayout);
    const failure = failReadsOfSettingsFile('EBUSY');
    const store = await import('../layoutPreferenceStore.js');
    const recovered = vi.fn(() => store.readAgentIslandLayoutPreferences().size);
    store.onAgentIslandLayoutRecovered(recovered);
    store.readAgentIslandLayoutPreferences();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(recovered).not.toHaveBeenCalled();

    failure.recover();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(recovered).toHaveBeenCalledOnce();
    expect(recovered).toHaveReturnedWith(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(() => store.writeAgentIslandLayoutPreferences(store.readAgentIslandLayoutPreferences(), [])).not.toThrow();
  } finally {
    vi.useRealTimers();
  }
});

it('still deletes a layout file whose content is broken', async () => {
  fs.writeFileSync(settingsFilePath(), '{broken');
  const store = await import('../layoutPreferenceStore.js');

  expect(store.readAgentIslandLayoutPreferences().size).toBe(0);
  expect(fs.existsSync(settingsFilePath())).toBe(false);
});
