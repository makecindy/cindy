import { describe, expect, it, vi } from 'vitest';
import { withTransientRemoteRetry } from '../deviceLinkContract.js';
import { endEveryRemoteAccess, endRemoteAccess, noteRemoteFailureTargets } from '../remoteAccessScope.js';

const refusal = (options?: ErrorOptions) => Object.assign(new Error('refused', options), { code: 'NOT_CONNECTED' });
async function attemptsWhen(error: Error, during: () => void, when: 'attempt' | 'backoff') {
  const operation = vi.fn(async () => {
    if (when === 'attempt') during();
    throw error;
  });
  await expect(withTransientRemoteRetry(operation, {
    maxAttempts: 3,
    sleep: async () => { if (when === 'backoff') during(); },
  })).rejects.toBe(error);
  return operation.mock.calls.length;
}

describe.each(['attempt', 'backoff'] as const)('retrying after access ended during the %s', when => {
  it('stops only for the target whose access ended', async () => {
    const error = refusal();
    noteRemoteFailureTargets(error, ['a']);
    expect(await attemptsWhen(error, () => endRemoteAccess('a'), when)).toBe(1);
    expect(await attemptsWhen(error, () => endRemoteAccess('b'), when)).toBe(3);
  });

  it('stops when one error was shared by several targets', async () => {
    const error = refusal();
    noteRemoteFailureTargets(error, ['a']);
    noteRemoteFailureTargets(error, ['b']);
    expect(await attemptsWhen(error, () => endRemoteAccess('a'), when)).toBe(1);
  });

  it('follows the cause of a wrapped error', async () => {
    const cause = refusal();
    noteRemoteFailureTargets(cause, ['a']);
    expect(await attemptsWhen(refusal({ cause }), () => endRemoteAccess('a'), when)).toBe(1);
    expect(await attemptsWhen(refusal({ cause }), () => endRemoteAccess('b'), when)).toBe(3);
  });

  it('stops an error of unknown origin when any access ended', async () => {
    expect(await attemptsWhen(refusal(), () => endRemoteAccess('a'), when)).toBe(1);
  });

  it('stops an account request only when every access ended', async () => {
    const error = refusal();
    noteRemoteFailureTargets(error, []);
    expect(await attemptsWhen(error, () => endRemoteAccess('a'), when)).toBe(3);
    expect(await attemptsWhen(error, endEveryRemoteAccess, when)).toBe(1);
  });
});

it('retries a request started after access ended', async () => {
  endRemoteAccess('a');
  const error = refusal();
  noteRemoteFailureTargets(error, ['a']);
  expect(await attemptsWhen(error, () => {}, 'attempt')).toBe(3);
});
