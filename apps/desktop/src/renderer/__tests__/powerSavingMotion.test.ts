// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentPowerNotice, AgentPowerNoticeApi } from '../../shared/agentPowerNotice';
import { installPowerSavingMotion, isPowerSavingMotion } from '../lib/powerSavingMotion';

function powerApi(read: Promise<AgentPowerNotice | null>) {
  let push: (notice: AgentPowerNotice | null) => void = () => {};
  const stop = vi.fn();
  const api: AgentPowerNoticeApi = {
    read: () => read,
    resumeSpeed: async () => null,
    onChanged: (callback) => { push = callback; return stop; },
  };
  return { api, stop, push: (notice: AgentPowerNotice | null) => push(notice) };
}

describe('power saving motion', () => {
  let dispose = () => {};
  afterEach(() => dispose());

  it('starts reduced when power is already short', async () => {
    dispose = installPowerSavingMotion(powerApi(Promise.resolve({ reason: 'low-battery' })).api);
    await Promise.resolve();
    expect(isPowerSavingMotion()).toBe(true);
  });

  it('follows later changes and ignores a slower first read', async () => {
    let resolveRead: (notice: AgentPowerNotice | null) => void = () => {};
    const power = powerApi(new Promise((resolve) => { resolveRead = resolve; }));
    dispose = installPowerSavingMotion(power.api);
    power.push({ reason: 'low-power-mode' });
    expect(isPowerSavingMotion()).toBe(true);
    resolveRead(null);
    await Promise.resolve();
    expect(isPowerSavingMotion()).toBe(true);
    power.push(null);
    expect(isPowerSavingMotion()).toBe(false);
  });

  it('restores normal motion when disposed or unsupported', () => {
    const power = powerApi(Promise.resolve(null));
    const stop = installPowerSavingMotion(power.api);
    power.push({ reason: 'losing-charge' });
    stop();
    expect(power.stop).toHaveBeenCalledOnce();
    expect(isPowerSavingMotion()).toBe(false);
    installPowerSavingMotion(undefined)();
    expect(isPowerSavingMotion()).toBe(false);
  });
});
