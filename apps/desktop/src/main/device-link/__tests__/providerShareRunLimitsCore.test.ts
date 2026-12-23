import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_REMOTE_AGENT_LIMITS, type RemoteAgentLimits } from '../../../shared/remoteAgentLimits.js';
import { PROVIDER_SHARE_COMMAND_ACTIONS } from '../providerShareManagementRuntimeCore.js';
import {
  executeProviderShareRunLimitsCommand,
  isProviderShareRunLimitsAction,
  parseProviderShareRunLimitsCommand,
  PROVIDER_SHARE_RUN_LIMIT_ACTIONS,
} from '../providerShareRunLimitsCore.js';

function store() {
  let value: RemoteAgentLimits = { ...DEFAULT_REMOTE_AGENT_LIMITS };
  const order: string[] = [];
  return {
    order,
    ports: {
      read: () => ({ value: { ...value }, defaults: DEFAULT_REMOTE_AGENT_LIMITS, isCustomized: false, customizedKeys: [] }),
      save: vi.fn(async (patch: Partial<RemoteAgentLimits> | null) => {
        order.push('save');
        value = patch === null ? { ...DEFAULT_REMOTE_AGENT_LIMITS } : { ...value, ...patch };
      }),
      usage: () => ({ total: 2, devices: 1, largestDevice: 2 }),
    },
  };
}

describe('provider share run limits core', () => {
  it('covers exactly the three run limit actions of the command channel', () => {
    expect(PROVIDER_SHARE_RUN_LIMIT_ACTIONS.every(action => PROVIDER_SHARE_COMMAND_ACTIONS.includes(action))).toBe(true);
    expect(PROVIDER_SHARE_COMMAND_ACTIONS.filter(isProviderShareRunLimitsAction)).toEqual(['get-run-limits', 'reset-run-limits', 'set-run-limits']);
  });

  it('parses only valid commands and copies the patch', () => {
    const limits = { perDevice: 2 };
    const parsed = parseProviderShareRunLimitsCommand({ action: 'set-run-limits', limits });
    expect(parsed).toEqual({ action: 'set-run-limits', limits: { perDevice: 2 } });
    expect(parsed.action === 'set-run-limits' && parsed.limits).not.toBe(limits);
    expect(parseProviderShareRunLimitsCommand({ action: 'reset-run-limits', limits })).toEqual({ action: 'reset-run-limits' });
    expect(() => parseProviderShareRunLimitsCommand({ action: 'set-run-limits', limits: { perDevice: 0 } })).toThrow(/INVALID_PARAMS/);
    expect(() => parseProviderShareRunLimitsCommand({ action: 'set-run-limits', limits: { unknown: 1 } })).toThrow(/INVALID_PARAMS/);
    expect(() => parseProviderShareRunLimitsCommand({ action: 'owned' })).toThrow(/INVALID_PARAMS/);
  });

  it('reads without writing and returns the live usage', async () => {
    const s = store();
    const assertCurrent = vi.fn();
    await expect(executeProviderShareRunLimitsCommand({ action: 'get-run-limits' }, s.ports, assertCurrent))
      .resolves.toMatchObject({ value: DEFAULT_REMOTE_AGENT_LIMITS, usage: { total: 2 } });
    expect(s.ports.save).not.toHaveBeenCalled();
    expect(assertCurrent).not.toHaveBeenCalled();
  });

  it('hands the caller check to the write and checks again before answering', async () => {
    const s = store();
    const assertCurrent = vi.fn(() => { s.order.push('check'); });
    const result = await executeProviderShareRunLimitsCommand({ action: 'set-run-limits', limits: { total: 3 } }, s.ports, assertCurrent);
    expect(result.value.total).toBe(3);
    expect(s.order).toEqual(['save', 'check']);
    expect(s.ports.save).toHaveBeenLastCalledWith({ total: 3 }, assertCurrent);
    await executeProviderShareRunLimitsCommand({ action: 'reset-run-limits' }, s.ports, assertCurrent);
    expect(s.ports.save).toHaveBeenLastCalledWith(null, assertCurrent);
    const lost = vi.fn(() => { throw new Error('OWNER_CHANGED'); });
    await expect(executeProviderShareRunLimitsCommand({ action: 'set-run-limits', limits: { total: 4 } }, s.ports, lost))
      .rejects.toThrow('OWNER_CHANGED');
  });
});
