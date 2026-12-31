import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';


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
  readAgentResourceSettings,
  writeAgentResourceSetting,
} from '../maker-host/agent-resource-settings-store';
import { configureUserDataDir } from '../userDataPath';

describe('agent resource settings store', () => {
  it('defaults to unlimited concurrency (0)', () => {
    expect(__testing.normalize(undefined).maxConcurrentCommands).toBe(0);
    expect(__testing.normalize({}).maxConcurrentCommands).toBe(0);
    expect(__testing.normalize(null).maxConcurrentCommands).toBe(0);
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
    expect(__testing.normalize({ maxConcurrentCommands: '5' }).maxConcurrentCommands).toBe(0);
    expect(__testing.normalize({ maxConcurrentCommands: Number.NaN }).maxConcurrentCommands).toBe(0);
    expect(
      __testing.normalize({ maxConcurrentCommands: Number.POSITIVE_INFINITY }).maxConcurrentCommands,
    ).toBe(0);
  });

  it('defaults process priority to normal and only accepts known tiers', () => {
    expect(__testing.normalize({}).processPriority).toBe('normal');
    expect(__testing.normalize({ processPriority: 'low' }).processPriority).toBe('low');
    expect(__testing.normalize({ processPriority: 'lowest' }).processPriority).toBe('lowest');
    expect(__testing.normalize({ processPriority: 'turbo' }).processPriority).toBe('normal');
    expect(__testing.normalize({ processPriority: 19 }).processPriority).toBe('normal');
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

  it('defaults toolchain thread cap to off and only accepts literal true', () => {
    expect(__testing.normalize({}).capToolchainThreads).toBe(false);
    expect(__testing.normalize({ capToolchainThreads: true }).capToolchainThreads).toBe(true);
    expect(__testing.normalize({ capToolchainThreads: 'yes' }).capToolchainThreads).toBe(false);
    expect(__testing.normalize({ capToolchainThreads: 1 }).capToolchainThreads).toBe(false);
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
