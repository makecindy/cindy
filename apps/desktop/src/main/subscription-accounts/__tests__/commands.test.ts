import { describe, expect, it } from 'vitest';
import { parseSubscriptionAccountCommand } from '../commands.js';

describe('parseSubscriptionAccountCommand', () => {
  it.each(['anthropic', 'openai'] as const)('accepts moving the built-in default %s account to its own provider', providerId => {
    expect(parseSubscriptionAccountCommand({ action: 'place', providerId, accountId: 'default', target: null })).toEqual({
      action: 'place', providerId, accountId: 'default', target: null,
    });
  });
});
