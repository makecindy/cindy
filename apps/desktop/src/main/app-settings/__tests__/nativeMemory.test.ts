import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info() {}, warn() {}, error() {}, debug() {} }) },
}));

import { readMemorySettingsState, writeMemorySetting } from '../../maker-host/memory-settings-store.js';
import { configureOwnerContext } from '../../ownerContext.js';
import { configureUserDataDir } from '../../userDataPath.js';
import { updateNativeMemorySettings } from '../memory.js';

const log = { warn: vi.fn() };

describe.each([['claude-code', 'claudeCode'], ['codex', 'codex']] as const)('the %s memory switch', (agentKind, key) => {
  let dir: string;
  let file: string;
  let live: boolean;
  const maker = {
    getAgentMemoryStatus: vi.fn(async () => ({ enabled: live, source: 'host-runtime' as const })),
    setAgentMemory: vi.fn(async (_kind: string, enabled: boolean) => {
      live = enabled;
      return { effective: 'immediate' as 'immediate' | 'next-session' };
    }),
  };
  const set = (enabled: boolean, guard?: { assertUnchanged(): void }) =>
    updateNativeMemorySettings(agentKind, enabled, { maker, writeMemorySetting, log }, guard as never);
  const saved = () => (JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>)[key] ?? true;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-native-memory-'));
    configureUserDataDir(dir);
    configureOwnerContext({ read: () => ({ dataOwnerId: null, generation: 0, boundaryPending: false }), fallbackBaseDir: () => dir });
    file = path.join(dir, 'memory-settings.json');
    fs.writeFileSync(file, JSON.stringify({ maker: false, [key]: false }));
    live = false;
    vi.clearAllMocks();
    maker.getAgentMemoryStatus.mockImplementation(async () => ({ enabled: live, source: 'host-runtime' as const }));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('stays off, untouched, when it was off and the settings file cannot be read to save the change', async () => {
    const read = fs.readFileSync as (...args: unknown[]) => unknown;
    const busy = vi.spyOn(fs, 'readFileSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (target === file) throw Object.assign(new Error('EBUSY: simulated'), { code: 'EBUSY' });
      return read(target, ...rest);
    }) as never);
    expect(readMemorySettingsState().value[key]).toBe(true);
    await expect(set(true)).rejects.toThrow(/unreadable/);
    expect(maker.setAgentMemory).not.toHaveBeenCalled();
    expect(live).toBe(false);
    busy.mockRestore();
    expect(saved()).toBe(false);
  });

  it('changes nothing when the settings were changed elsewhere before it is saved', async () => {
    await expect(set(true, { assertUnchanged: () => { throw new Error('changed meanwhile'); } })).rejects.toThrow('changed meanwhile');
    expect(maker.setAgentMemory).not.toHaveBeenCalled();
    expect(live).toBe(false);
    expect(saved()).toBe(false);
  });

  it('can be turned off without the engine being able to start', async () => {
    fs.writeFileSync(file, JSON.stringify({ maker: false, [key]: true }));
    live = true;
    maker.getAgentMemoryStatus.mockRejectedValue(new Error('the engine cannot start'));
    maker.setAgentMemory.mockImplementationOnce(async (_kind, enabled) => { live = enabled; return { effective: 'next-session' }; });
    await expect(set(false)).resolves.toMatchObject({ effective: 'next-session', isCustomized: true });
    expect(live).toBe(false);
    expect(saved()).toBe(false);
  });

  it('keeps the saved choice and says it applies next time when the running engine refuses it', async () => {
    maker.setAgentMemory.mockRejectedValueOnce(new Error('connection lost'));
    await expect(set(true)).resolves.toMatchObject({ effective: 'next-session', isCustomized: true });
    expect(saved()).toBe(true);
    expect(log.warn).toHaveBeenCalledOnce();
  });

  it('saves the choice before applying it, both on and off', async () => {
    for (const enabled of [true, false]) {
      maker.setAgentMemory.mockImplementationOnce(async (_kind, next) => {
        expect(saved()).toBe(enabled);
        live = next;
        return { effective: 'immediate' };
      });
      await expect(set(enabled)).resolves.toMatchObject({ effective: 'immediate' });
      expect(live).toBe(enabled);
      expect(readMemorySettingsState().value[key]).toBe(enabled);
    }
  });
});
