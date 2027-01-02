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
    setAgentMemory: vi.fn(async (_kind: string, enabled: boolean) => { live = enabled; return { effective: 'next-session' as const }; }),
  };
  const set = (enabled: boolean, guard?: { assertUnchanged(): void }) =>
    updateNativeMemorySettings(agentKind, enabled, { maker, writeMemorySetting, log }, guard as never);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-native-memory-'));
    configureUserDataDir(dir);
    configureOwnerContext({ read: () => ({ dataOwnerId: null, generation: 0, boundaryPending: false }), fallbackBaseDir: () => dir });
    file = path.join(dir, 'memory-settings.json');
    fs.writeFileSync(file, JSON.stringify({ maker: false, [key]: false }));
    live = false;
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('stays off when it was off and the settings file cannot be read to save the change', async () => {
    const read = fs.readFileSync as (...args: unknown[]) => unknown;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (target === file) throw Object.assign(new Error('EBUSY: simulated'), { code: 'EBUSY' });
      return read(target, ...rest);
    }) as never);
    expect(readMemorySettingsState().value[key]).toBe(true);
    await expect(set(true)).rejects.toThrow(/unreadable/);
    expect(live).toBe(false);
    expect(log.warn).toHaveBeenCalledOnce();
  });

  it('goes back to the state it was in, not the saved one, when the settings change before it is saved', async () => {
    fs.writeFileSync(file, JSON.stringify({ maker: true, [key]: true }));
    const assertUnchanged = vi.fn().mockReturnValueOnce(undefined).mockImplementation(() => { throw new Error('changed meanwhile'); });
    await expect(set(true, { assertUnchanged })).rejects.toThrow('changed meanwhile');
    expect(live).toBe(false);
  });

  it('changes nothing when the current state cannot be read', async () => {
    maker.getAgentMemoryStatus.mockRejectedValueOnce(new Error('not running'));
    await expect(set(true)).rejects.toThrow('not running');
    expect(maker.setAgentMemory).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ [key]: false });
  });

  it('turns on and saves the choice', async () => {
    await expect(set(true)).resolves.toMatchObject({ effective: 'next-session', isCustomized: true });
    expect(live).toBe(true);
    expect(readMemorySettingsState().value[key]).toBe(true);
  });
});
