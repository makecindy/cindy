import { describe, expect, it } from 'vitest';
import { createAccountSwitchRounds } from '../accountSwitchRoundsCore.js';
import { PROVIDER_GROUP_TURN_WINDOW_MS } from '../router.js';

describe('createAccountSwitchRounds', () => {
  it('offers each account once per round and starts over after the window or a reset', async () => {
    let now = 1_000;
    const rounds = createAccountSwitchRounds(() => now);
    const ask = (session: string, token: string | null) => rounds.untried(session, Promise.resolve(token));

    expect(await ask('a', 'first')).toBe('first');
    rounds.note('a', 'first');
    expect(await ask('a', 'first')).toBeNull();
    expect(await ask('a', 'second')).toBe('second');
    expect(await ask('b', 'first')).toBe('first');

    now += PROVIDER_GROUP_TURN_WINDOW_MS;
    expect(await ask('a', 'first')).toBeNull();
    now += 1;
    expect(await ask('a', 'first')).toBe('first');

    rounds.note('a', 'first');
    rounds.reset('a');
    expect(await ask('a', 'first')).toBe('first');
  });

  it('offers nothing when the accounts cannot be read', async () => {
    const rounds = createAccountSwitchRounds(Date.now);
    expect(await rounds.untried('a', Promise.reject(new Error('unreadable')))).toBeNull();
    expect(await rounds.untried('a', Promise.resolve(null))).toBeNull();
  });
});
