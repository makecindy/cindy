import { describe, expect, it, vi } from 'vitest';

import type { AgentResourceSettings } from '../../maker-host/agent-resource-settings-store';
import { sameAgentResourceLimits } from '../../../shared/agentResourcePresets';
import { createResourceGovernor } from '../governorCore';
import { startPowerConstraintMonitor } from '../powerMonitorCore';

const FULL: AgentResourceSettings = {
  maxConcurrentCommands: 0, processPriority: 'normal', capToolchainThreads: false, maxDelegationDepth: 4, saveWhenPowerIsShort: true,
};
const BALANCED: AgentResourceSettings = { ...FULL, maxConcurrentCommands: 9, processPriority: 'low', capToolchainThreads: true };
const BACKGROUND: AgentResourceSettings = { ...FULL, maxConcurrentCommands: 2, processPriority: 'lowest', capToolchainThreads: true };

function setup(settings: AgentResourceSettings, platform: NodeJS.Platform = 'darwin') {
  const state = { settings, hot: false, tight: false, lagging: false, at: 0 };
  const governor = createResourceGovernor({
    readSettings: () => state.settings,
    isBalanced: (current) => sameAgentResourceLimits(current, BALANCED),
    cpuHot: () => state.hot,
    memoryTight: () => state.tight,
    lagging: () => state.lagging,
    platform,
    now: () => state.at,
  });
  const heavyAfter = (seconds: number) => {
    let heavy = 0;
    for (let passed = 0; passed < seconds; passed += 1) {
      state.at += 1_000;
      heavy = governor.commandLimits().heavy;
    }
    return heavy;
  };
  return { state, governor, heavyAfter };
}

describe('balanced adjusts itself', () => {
  it('only limits heavy work, so light commands never wait', () => {
    const { governor } = setup(BALANCED);
    expect(governor.commandLimits()).toEqual({ total: 0, heavy: 9 });
    expect(governor.processPriority()).toBe('normal');
  });

  it('halves new heavy work while the CPU is full and recovers step by step', () => {
    const { state, heavyAfter } = setup(BALANCED);
    state.hot = true;
    expect(heavyAfter(120)).toBe(4);
    state.hot = false;
    expect(heavyAfter(14)).toBe(4);
    expect(heavyAfter(2)).toBe(5);
    expect(heavyAfter(15)).toBe(6);
    expect(heavyAfter(60)).toBe(9);
  });

  it('keeps cutting back while memory stays tight, down to one', () => {
    const { state, governor, heavyAfter } = setup(BALANCED);
    state.tight = true;
    expect(heavyAfter(1)).toBe(4);
    expect(heavyAfter(31)).toBe(2);
    expect(heavyAfter(31)).toBe(1);
    expect(heavyAfter(120)).toBe(1);
    expect(governor.commandLimits().total).toBe(0);
  });

  it('steps back only while the computer is sluggish on macOS', () => {
    const { state, governor } = setup(BALANCED);
    state.lagging = true;
    expect(governor.processPriority()).toBe('lowest');
    state.lagging = false;
    state.at = 59_000;
    expect(governor.processPriority()).toBe('lowest');
    state.at = 61_000;
    expect(governor.processPriority()).toBe('normal');
  });

  it.each(['win32', 'linux'] as const)('leaves processes alone on %s until the computer is sluggish', (platform) => {
    const { state, governor } = setup(BALANCED, platform);
    expect(governor.processPriority()).toBe('normal');
    state.lagging = true;
    expect(governor.processPriority()).toBe('low');
  });
});

describe('a sluggish computer runs fewer heavy commands', () => {
  it.each(['darwin', 'win32', 'linux'] as const)('without the priority being read first on %s', (platform) => {
    const { state, governor, heavyAfter } = setup(BALANCED, platform);
    state.lagging = true;
    expect(governor.commandLimits().heavy).toBe(4);
    expect(heavyAfter(31)).toBe(2);
    state.lagging = false;
    expect(heavyAfter(58)).toBe(1);
    expect(heavyAfter(180)).toBe(9);
  });

  it.each(['normal', 'lowest'] as const)('with a hand-picked %s priority', (processPriority) => {
    const { state, governor } = setup({ ...BALANCED, processPriority });
    state.lagging = true;
    expect(governor.commandLimits().heavy).toBe(4);
    expect(governor.processPriority()).toBe(processPriority);
  });
});

describe('the other tiers stay as chosen', () => {
  it('keeps a hand-picked limit and priority exactly as set', () => {
    const { governor } = setup({ ...BALANCED, maxConcurrentCommands: 7 }, 'win32');
    expect(governor.commandLimits()).toEqual({ total: 7, heavy: 7 });
    expect(governor.processPriority()).toBe('low');
    expect(governor.commandThreadSettings().keepProjectWorkers).toBe(false);
  });

  it('never slows full speed because of load', () => {
    const { state, governor } = setup(FULL);
    Object.assign(state, { hot: true, tight: true, lagging: true });
    expect(governor.commandLimits()).toEqual({ total: 0, heavy: 0 });
    expect(governor.processPriority()).toBe('normal');
  });

  it('respects a limit of one', () => {
    const { state, governor } = setup({ ...BALANCED, maxConcurrentCommands: 1 });
    expect(governor.commandLimits()).toEqual({ total: 1, heavy: 1 });
    state.hot = true;
    governor.setPowerReason('low-battery');
    expect(governor.commandLimits()).toEqual({ total: 1, heavy: 1 });
  });
});

describe('short on power', () => {
  it.each([['full speed', FULL, 0], ['balanced', BALANCED, 9]] as const)('slows %s without touching its settings', (_name, settings, heavy) => {
    const { state, governor } = setup(settings);
    const before = structuredClone(state.settings);
    governor.setPowerReason('losing-charge');
    expect(governor.commandLimits()).toEqual({ total: 0, heavy: 2 });
    expect(governor.processPriority()).toBe('lowest');
    expect(governor.commandThreadSettings()).toMatchObject({ capToolchainThreads: true, processPriority: 'lowest' });
    governor.setPowerReason(null);
    expect(governor.commandLimits()).toEqual({ total: 0, heavy });
    expect(governor.processPriority()).toBe('normal');
    expect(state.settings).toEqual(before);
  });

  it('tells the user once Agents are really slowed, and stops when power recovers', () => {
    const { governor } = setup(FULL);
    const notices: unknown[] = [];
    governor.onNotice((notice) => notices.push(notice));
    governor.setPowerReason('low-battery');
    governor.noteSlowedProcesses(0);
    expect(notices).toEqual([]);
    governor.noteSlowedProcesses(3);
    governor.noteSlowedProcesses(2);
    governor.setPowerReason('low-power-mode');
    governor.setPowerReason(null);
    expect(notices).toEqual([{ reason: 'low-battery' }, { reason: 'low-power-mode' }, null]);
  });

  it('returns to the chosen speed on request until the next shortage', () => {
    const { governor } = setup(BALANCED);
    governor.setPowerReason('low-battery');
    governor.noteSlowedProcesses(1);
    governor.declinePowerSaving();
    expect(governor.notice()).toBeNull();
    expect(governor.commandLimits().heavy).toBe(9);
    expect(governor.processPriority()).toBe('normal');
    governor.setPowerReason('losing-charge');
    expect(governor.commandLimits().heavy).toBe(9);
    governor.setPowerReason(null);
    governor.setPowerReason('low-battery');
    expect(governor.commandLimits().heavy).toBe(2);
  });

  it('does nothing when switched off, and stays quiet when background already covers it', () => {
    const off = setup({ ...FULL, saveWhenPowerIsShort: false });
    off.governor.setPowerReason('low-battery');
    off.governor.noteSlowedProcesses(3);
    expect(off.governor.notice()).toBeNull();
    expect(off.governor.processPriority()).toBe('normal');
    const background = setup(BACKGROUND);
    background.governor.setPowerReason('low-battery');
    background.governor.noteSlowedProcesses(3);
    expect(background.governor.notice()).toBeNull();
    expect(background.governor.commandLimits()).toEqual({ total: 2, heavy: 2 });
  });

  it('removes the notice as soon as the setting is switched off', () => {
    const { state, governor } = setup(FULL);
    const listener = vi.fn();
    governor.onNotice(listener);
    governor.setPowerReason('low-battery');
    governor.noteSlowedProcesses(1);
    state.settings = { ...FULL, saveWhenPowerIsShort: false };
    governor.refresh();
    expect(listener).toHaveBeenLastCalledWith(null);
  });
});

describe('power monitor', () => {
  const log = { info: vi.fn(), warn: vi.fn() };

  it('samples only while the setting is on and survives read failures', async () => {
    let wanted = true;
    const read = vi.fn(async () => ({ lowPowerMode: true }));
    const setPowerReason = vi.fn();
    const monitor = startPowerConstraintMonitor({
      governor: { wantsPowerSamples: () => wanted, setPowerReason }, log, platform: 'darwin', read,
    });
    await vi.waitFor(() => expect(setPowerReason).toHaveBeenLastCalledWith('low-power-mode'));
    read.mockRejectedValue(new Error('unavailable'));
    await monitor.poll();
    await monitor.poll();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(setPowerReason).toHaveBeenCalledTimes(1);
    wanted = false;
    read.mockClear();
    await monitor.poll();
    expect(read).not.toHaveBeenCalled();
    expect(setPowerReason).toHaveBeenLastCalledWith(null);
    monitor.stop();
  });

  it('is inactive on other systems', async () => {
    const read = vi.fn();
    const monitor = startPowerConstraintMonitor({
      governor: { wantsPowerSamples: () => true, setPowerReason: vi.fn() }, log, platform: 'linux', read,
    });
    await monitor.poll();
    expect(read).not.toHaveBeenCalled();
  });
});
