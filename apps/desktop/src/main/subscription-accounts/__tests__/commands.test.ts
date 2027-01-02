import { describe, expect, it } from 'vitest';
import { parseReserveGrant, parseSubscriptionAccountCommand } from '../commands.js';

describe('parseSubscriptionAccountCommand', () => {
  it.each(['anthropic', 'openai'] as const)('accepts moving the built-in default %s account to its own provider', providerId => {
    expect(parseSubscriptionAccountCommand({ action: 'place', providerId, accountId: 'default', target: null })).toEqual({
      action: 'place', providerId, accountId: 'default', target: null,
    });
  });

  it('accepts a whole-number reserve from 0 to 99 for one account', () => {
    const command = { action: 'configure', providerId: 'anthropic', accountId: 'default' };
    expect(parseSubscriptionAccountCommand({ ...command, reservePercent: 0, reserveUntilReset: false }))
      .toEqual({ ...command, reservePercent: 0, reserveUntilReset: false });
    for (const reservePercent of [-1, 100, 12.5, '20'])
      expect(() => parseSubscriptionAccountCommand({ ...command, reservePercent })).toThrow('INVALID_PARAMS');
  });

  it('reads a request to use the reserve for one task', () => {
    expect(parseReserveGrant({ action: 'use-reserve', taskId: 'task-1' })).toEqual({ taskId: 'task-1' });
    expect(parseReserveGrant({ action: 'read', taskId: 'task-1' })).toBeNull();
    for (const taskId of [undefined, '', '../x', 'x'.repeat(257)])
      expect(() => parseReserveGrant({ action: 'use-reserve', taskId })).toThrow('INVALID_PARAMS');
  });
});
