import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: {
    child: () => ({
      info: vi.fn(),
      warn: vi.fn(),
    }),
  },
}));

import {
  __testing,
  getAgentResourceSettingsStore,
  inspectAgentResourceSettings,
  isBalancedAgentResources,
  readAgentResourceSettings,
  readAgentResourceSettingsState,
  resetAgentResourceSettings,
  writeAgentResourceSetting,
} from '../maker-host/agent-resource-settings-store';
import { UNLIMITED_AGENT_RESOURCES, balancedAgentResources } from '../../shared/agentResourcePresets';
import { configureUserDataDir } from '../userDataPath';

const BALANCED = balancedAgentResources(os.availableParallelism());
const CUSTOM_LIMIT = BALANCED.maxConcurrentCommands + 1;

describe('balanced by default', () => {
  let userDataDir: string;
  let file: string;
  const save = (value: Record<string, unknown>) => fs.writeFileSync(file, JSON.stringify(value));
  const saved = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown> : null);

  beforeEach(() => {
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-resource-default-'));
    configureUserDataDir(userDataDir);
    file = path.join(userDataDir, 'agent-resource-settings.json');
  });
  afterEach(() => {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  });

  it('is balanced until someone chooses otherwise', () => {
    expect(readAgentResourceSettings()).toMatchObject(BALANCED);
    expect(isBalancedAgentResources(readAgentResourceSettings())).toBe(true);
    save({ maxDelegationDepth: 6 });
    expect(readAgentResourceSettings()).toMatchObject({ ...BALANCED, maxDelegationDepth: 6 });
  });

  it.each([
    [{ maxConcurrentCommands: 7 }],
    [{ processPriority: 'low' }],
    [{ capToolchainThreads: true, maxDelegationDepth: 2 }],
    [{ maxConcurrentCommands: 2, processPriority: 'lowest', capToolchainThreads: true }],
  ])('keeps limits saved by an earlier version as they were: %j', async (earlier) => {
    save(earlier);
    const expected = { ...UNLIMITED_AGENT_RESOURCES, ...earlier };
    expect(readAgentResourceSettings()).toMatchObject(expected);
    expect(inspectAgentResourceSettings()).toMatchObject({ status: 'ready', value: expected });
    expect(getAgentResourceSettingsStore().inspect()).toMatchObject({ status: 'ready', value: expected });
    writeAgentResourceSetting('saveWhenPowerIsShort', false);
    expect(readAgentResourceSettings()).toMatchObject(expected);
  });

  it('remembers full speed and goes back to balanced on request', () => {
    for (const key of ['maxConcurrentCommands', 'processPriority', 'capToolchainThreads'] as const) {
      writeAgentResourceSetting(key, UNLIMITED_AGENT_RESOURCES[key]);
    }
    expect(saved()).toEqual(UNLIMITED_AGENT_RESOURCES);
    expect(readAgentResourceSettings()).toMatchObject(UNLIMITED_AGENT_RESOURCES);

    for (const key of ['maxConcurrentCommands', 'processPriority', 'capToolchainThreads'] as const) {
      writeAgentResourceSetting(key, BALANCED[key]);
    }
    expect(saved()).toBeNull();
    expect(readAgentResourceSettingsState()).toMatchObject({ value: BALANCED, isCustomized: false });
  });

  it('changes only the limit that was edited', () => {
    writeAgentResourceSetting('maxConcurrentCommands', CUSTOM_LIMIT);
    expect(saved()).toEqual({ ...BALANCED, maxConcurrentCommands: CUSTOM_LIMIT });
    expect(inspectAgentResourceSettings()).toMatchObject({ value: { ...BALANCED, maxConcurrentCommands: CUSTOM_LIMIT } });
    resetAgentResourceSettings();
    expect(readAgentResourceSettings()).toMatchObject(BALANCED);
  });

  it('treats edits and clears from another device the same way', async () => {
    const store = getAgentResourceSettingsStore();
    const edited = await store.commitAtomic({ set: { maxConcurrentCommands: CUSTOM_LIMIT } });
    expect(edited.value).toMatchObject({ ...BALANCED, maxConcurrentCommands: CUSTOM_LIMIT });
    const reread = store.inspect();
    expect(reread.revision).toBe(edited.revision);

    const cleared = await store.commitAtomic({ clear: ['maxConcurrentCommands'] });
    expect(cleared).toMatchObject({ value: BALANCED, isCustomized: false });
    expect(saved()).toBeNull();

    save({ maxConcurrentCommands: 0, processPriority: 'normal', capToolchainThreads: false });
    const partly = await store.commitAtomic({ clear: ['maxConcurrentCommands'] });
    expect(partly.value).toMatchObject({ ...UNLIMITED_AGENT_RESOURCES, maxConcurrentCommands: BALANCED.maxConcurrentCommands });
  });
});

describe('agent resource settings store', () => {
  it('defaults to the balanced limit', () => {
    for (const raw of [undefined, {}, null]) expect(__testing.normalize(raw)).toMatchObject(BALANCED);
  });

  it('preserves zero as the unlimited value', () => {
    expect(__testing.normalize({ maxConcurrentCommands: 0 }).maxConcurrentCommands).toBe(0);
  });

  it('floors and clamps the concurrency limit', () => {
    expect(__testing.normalize({ maxConcurrentCommands: 4.9 }).maxConcurrentCommands).toBe(4);
    expect(__testing.normalize({ maxConcurrentCommands: -3 }).maxConcurrentCommands).toBe(0);
    expect(__testing.normalize({ maxConcurrentCommands: 9999 }).maxConcurrentCommands).toBe(64);
  });

  it('falls back to default on non-numeric values', () => {
    expect(__testing.normalize({ maxConcurrentCommands: '5' }).maxConcurrentCommands).toBe(BALANCED.maxConcurrentCommands);
    expect(__testing.normalize({ maxConcurrentCommands: Number.NaN }).maxConcurrentCommands).toBe(BALANCED.maxConcurrentCommands);
    expect(
      __testing.normalize({ maxConcurrentCommands: Number.POSITIVE_INFINITY }).maxConcurrentCommands,
    ).toBe(BALANCED.maxConcurrentCommands);
  });

  it('defaults process priority to low and only accepts known tiers', () => {
    expect(__testing.normalize({}).processPriority).toBe('low');
    expect(__testing.normalize({ processPriority: 'normal' }).processPriority).toBe('normal');
    expect(__testing.normalize({ processPriority: 'low' }).processPriority).toBe('low');
    expect(__testing.normalize({ processPriority: 'lowest' }).processPriority).toBe('lowest');
    expect(__testing.normalize({ processPriority: 'turbo' }).processPriority).toBe('low');
    expect(__testing.normalize({ processPriority: 19 }).processPriority).toBe('low');
  });

  it('defaults delegation depth limit to 4 and falls back on missing or invalid values', () => {
    expect([undefined, {}, { saveWhenPowerIsShort: 'no' }].map((raw) => __testing.normalize(raw).saveWhenPowerIsShort)).toEqual([true, true, true]);
    expect(__testing.normalize({ saveWhenPowerIsShort: false }).saveWhenPowerIsShort).toBe(false);
    expect(__testing.normalize(undefined).maxDelegationDepth).toBe(4);
    expect(__testing.normalize({}).maxDelegationDepth).toBe(4);
    expect(__testing.normalize(null).maxDelegationDepth).toBe(4);
    expect(__testing.normalize({ maxDelegationDepth: 0 }).maxDelegationDepth).toBe(0);
    expect(__testing.normalize({ maxDelegationDepth: 7 }).maxDelegationDepth).toBe(7);
    expect(__testing.normalize({ maxDelegationDepth: 0.5 }).maxDelegationDepth).toBe(4);
    expect(__testing.normalize({ maxDelegationDepth: 3.5 }).maxDelegationDepth).toBe(4);
    expect(__testing.normalize({ maxDelegationDepth: 7.9 }).maxDelegationDepth).toBe(4);
    expect(__testing.normalize({ maxDelegationDepth: 999 }).maxDelegationDepth).toBe(16);
    expect(__testing.normalize({ maxDelegationDepth: -1 }).maxDelegationDepth).toBe(4);
    expect(__testing.normalize({ maxDelegationDepth: '8' }).maxDelegationDepth).toBe(4);
    expect(__testing.normalize({ maxDelegationDepth: Number.NaN }).maxDelegationDepth).toBe(4);
    expect(__testing.normalize({ maxDelegationDepth: Number.POSITIVE_INFINITY }).maxDelegationDepth).toBe(4);
  });

  it('falls back to 4 when the settings file stores a fractional delegation depth limit', () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-resource-depth-'));
    configureUserDataDir(userDataDir);
    const file = path.join(userDataDir, 'agent-resource-settings.json');
    try {
      fs.writeFileSync(file, JSON.stringify({ maxDelegationDepth: 0.5 }), 'utf-8');
      expect(readAgentResourceSettings().maxDelegationDepth).toBe(4);
    } finally {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  it('defaults toolchain thread cap to on and only accepts a literal boolean', () => {
    expect(__testing.normalize({}).capToolchainThreads).toBe(true);
    expect(__testing.normalize({ capToolchainThreads: false }).capToolchainThreads).toBe(false);
    expect(__testing.normalize({ capToolchainThreads: 'no' }).capToolchainThreads).toBe(true);
    expect(__testing.normalize({ capToolchainThreads: 0 }).capToolchainThreads).toBe(true);
  });

  it('does not clobber out-of-process file edits when writing another key', () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-resource-store-'));
    configureUserDataDir(userDataDir);
    const file = path.join(userDataDir, 'agent-resource-settings.json');
    try {
      writeAgentResourceSetting('maxConcurrentCommands', 5);
      const onDisk = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
      fs.writeFileSync(file, JSON.stringify({ ...onDisk, processPriority: 'low' }, null, 2));
      const bumped = new Date(Date.now() + 5_000);
      fs.utimesSync(file, bumped, bumped);

      writeAgentResourceSetting('capToolchainThreads', true);

      const finalOnDisk = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
      expect(finalOnDisk.processPriority).toBe('low');
      expect(finalOnDisk.maxConcurrentCommands).toBe(5);
      expect(finalOnDisk.capToolchainThreads).toBe(true);
      expect(readAgentResourceSettings()).toEqual({
        maxConcurrentCommands: 5,
        processPriority: 'low',
        capToolchainThreads: true,
        maxDelegationDepth: 4,
        saveWhenPowerIsShort: true,
      });
    } finally {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
