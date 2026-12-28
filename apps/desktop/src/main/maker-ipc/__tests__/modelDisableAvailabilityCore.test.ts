import { describe, expect, it, vi } from 'vitest';

import {
  createModelDisableAvailabilityGate,
  requiresStandbyAvailabilityRevocation,
} from '../modelDisableAvailabilityCore.js';

function createSerialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => T | Promise<T>): Promise<T> => {
    const result = tail.catch(() => undefined).then(work);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('modelDisableAvailabilityCore', () => {
  it('requires standby availability revocation only for local disable operations', () => {
    expect(requiresStandbyAvailabilityRevocation({ kind: 'provider', disabled: true })).toBe(true);
    expect(requiresStandbyAvailabilityRevocation({ kind: 'model', disabled: true })).toBe(true);
    expect(requiresStandbyAvailabilityRevocation({ kind: 'provider', disabled: false })).toBe(false);
    expect(requiresStandbyAvailabilityRevocation({ kind: 'model', disabled: false })).toBe(false);
    expect(requiresStandbyAvailabilityRevocation({ kind: 'reset' })).toBe(false);
    expect(requiresStandbyAvailabilityRevocation({ kind: 'provider-hidden' })).toBe(false);
    expect(
      requiresStandbyAvailabilityRevocation({
        kind: 'provider',
        disabled: true,
        remoteDeviceId: 'peer-1',
      }),
    ).toBe(false);
    expect(
      requiresStandbyAvailabilityRevocation({
        kind: 'provider',
        disabled: false,
        remoteDeviceId: 'peer-1',
      }),
    ).toBe(false);
  });

  it('prevents a slow provider disable from reverting a newer enable or reset', async () => {
    const gate = createModelDisableAvailabilityGate();
    const enqueue = createSerialQueue();
    const revocationGate = createDeferred();
    const revocationEntered = createDeferred();
    const writes: Array<{ op: string; value: boolean | 'reset' }> = [];

    const disablePromise = gate.run({
      request: { kind: 'provider', providerId: 'openai', disableKey: 'openai', disabled: true },
      enqueue,
      withAvailabilityPolicyMutation: async (_providerId, work) => {
        revocationEntered.resolve();
        await revocationGate.promise;
        return work();
      },
      execute: async (context) => {
        if (context.isSuperseded()) return { ok: true, skipped: true };
        writes.push({ op: 'provider', value: true });
        return { ok: true, skipped: false };
      },
    });

    await revocationEntered.promise;

    const enableResult = await gate.run({
      request: { kind: 'provider', providerId: 'openai', disableKey: 'openai', disabled: false },
      enqueue,
      withAvailabilityPolicyMutation: async () => {
        throw new Error('should not revoke standby on enable');
      },
      execute: async (context) => {
        writes.push({ op: 'provider', value: false });
        context.commitSupersede();
        return { ok: true };
      },
    });
    expect(enableResult).toEqual({ ok: true });

    revocationGate.resolve();
    const disableResult = await disablePromise;
    expect(disableResult).toEqual({ ok: true, skipped: true });
    expect(writes).toEqual([{ op: 'provider', value: false }]);
  });

  it('does not let provider-hidden or a failed enable cancel an in-flight provider disable', async () => {
    const gate = createModelDisableAvailabilityGate();
    const enqueue = createSerialQueue();
    const revocationGate = createDeferred();
    const revocationEntered = createDeferred();
    const writes: string[] = [];

    const disablePromise = gate.run({
      request: { kind: 'provider', providerId: 'openai', disableKey: 'openai', disabled: true },
      enqueue,
      withAvailabilityPolicyMutation: async (_providerId, work) => {
        revocationEntered.resolve();
        await revocationGate.promise;
        return work();
      },
      execute: async (context) => {
        if (!context.isSuperseded()) writes.push('disable:openai');
        return { ok: true };
      },
    });

    await revocationEntered.promise;

    await gate.run({
      request: { kind: 'provider-hidden', providerId: 'openai', disableKey: 'openai' },
      enqueue,
      withAvailabilityPolicyMutation: async () => {
        throw new Error('unexpected revocation');
      },
      execute: async (context) => {
        writes.push('hidden:openai');
        context.commitSupersede();
        return { ok: true };
      },
    });

    await expect(
      gate.run({
        request: { kind: 'provider', providerId: 'openai', disableKey: 'openai', disabled: false },
        enqueue,
        withAvailabilityPolicyMutation: async () => {
          throw new Error('unexpected revocation');
        },
        execute: async () => {
          throw new Error('persist failed');
        },
      }),
    ).rejects.toThrow('persist failed');

    revocationGate.resolve();
    await disablePromise;
    expect(writes).toEqual(['hidden:openai', 'disable:openai']);
  });

  it('filters superseded model IDs while preserving non-overlapping models and allows newer disables', async () => {
    const gate = createModelDisableAvailabilityGate();
    const enqueue = createSerialQueue();
    const firstGate = createDeferred();
    const firstEntered = createDeferred();
    const writes: Array<{ kind: string; models?: readonly string[]; value?: boolean }> = [];

    const firstDisable = gate.run({
      request: {
        kind: 'model',
        providerId: 'openai',
        disableKey: 'openai',
        disabled: true,
        modelIds: ['gpt-5', 'gpt-4o'],
      },
      enqueue,
      withAvailabilityPolicyMutation: async (_providerId, work) => {
        firstEntered.resolve();
        await firstGate.promise;
        return work();
      },
      execute: async (context) => {
        if (context.isSuperseded()) return { ok: true };
        writes.push({ kind: 'model', models: context.activeModelIds, value: true });
        return { ok: true };
      },
    });

    await firstEntered.promise;

    await gate.run({
      request: {
        kind: 'model',
        providerId: 'openai',
        disableKey: 'openai',
        disabled: false,
        modelIds: ['gpt-5'],
      },
      enqueue,
      withAvailabilityPolicyMutation: async () => {
        throw new Error('unexpected revocation');
      },
      execute: async (context) => {
        writes.push({ kind: 'model', models: context.activeModelIds, value: false });
        context.commitSupersede();
        return { ok: true };
      },
    });

    const secondDisable = gate.run({
      request: {
        kind: 'model',
        providerId: 'openai',
        disableKey: 'openai',
        disabled: true,
        modelIds: ['gpt-5'],
      },
      enqueue,
      withAvailabilityPolicyMutation: async (_providerId, work) => work(),
      execute: async (context) => {
        if (context.isSuperseded()) return { ok: true };
        writes.push({ kind: 'model', models: context.activeModelIds, value: true });
        return { ok: true };
      },
    });

    firstGate.resolve();
    await Promise.all([firstDisable, secondDisable]);
    expect(writes).toEqual([
      { kind: 'model', models: ['gpt-5'], value: false },
      { kind: 'model', models: ['gpt-5'], value: true },
      { kind: 'model', models: ['gpt-4o'], value: true },
    ]);
  });

  it('logs standby availability revocation failure once without double-logging execute errors', async () => {
    const gate = createModelDisableAvailabilityGate();
    const enqueue = createSerialQueue();
    const warn = vi.fn();

    const apiError = Object.assign(new Error('standby unavailable'), {
      code: 'HTTP_503',
      statusCode: 503,
    });
    await expect(
      gate.run({
        request: { kind: 'provider', providerId: 'openai', disableKey: 'openai', disabled: true },
        enqueue,
        withAvailabilityPolicyMutation: async () => {
          throw apiError;
        },
        execute: async () => ({ ok: true }),
        log: { warn },
      }),
    ).rejects.toBe(apiError);

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'model disable standby availability revocation failed',
      expect.objectContaining({
        providerId: 'openai',
        kind: 'provider',
        code: 'HTTP_503',
        statusCode: 503,
        error: expect.stringContaining('standby unavailable'),
      }),
    );

    warn.mockClear();
    await expect(
      gate.run({
        request: { kind: 'provider', providerId: 'openai', disableKey: 'openai', disabled: true },
        enqueue,
        withAvailabilityPolicyMutation: async (_providerId, work) => work(),
        execute: async () => {
          throw new Error('local persist failed');
        },
        log: { warn },
      }),
    ).rejects.toThrow('local persist failed');
    expect(warn).not.toHaveBeenCalled();
  });
});
