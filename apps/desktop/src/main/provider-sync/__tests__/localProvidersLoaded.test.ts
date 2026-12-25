import { describe, expect, it } from 'vitest';
import {
  createAccountProviderReadinessBarrier,
  type AccountProviderReadinessBarrier,
} from '../../maker-host/account-provider-readiness-barrier.js';
import { createLocalProvidersLoaded } from '../localProvidersLoaded.js';

const ALICE = 'cloud:alice:1';
const ALICE_AGAIN = 'cloud:alice:2';
const BOB = 'cloud:bob:3';

function computer() {
  const barrier = createAccountProviderReadinessBarrier();
  const state = { scope: ALICE, changingAccount: false };
  const loaded = createLocalProvidersLoaded({
    barrier,
    scope: () => state.scope,
    boundaryPending: () => state.changingAccount,
  });
  return { barrier, state, loaded };
}

function load(barrier: AccountProviderReadinessBarrier, scope: string) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let complete = true;
  const done = barrier.start(scope, async (handle) => {
    await held;
    if (complete) handle.markDiscoveryComplete();
  }, () => undefined);
  return {
    async finish(loadedAll = true) {
      complete = loadedAll;
      release();
      await done;
    },
  };
}

function ask(loaded: () => Promise<boolean>) {
  const asked: { answer?: boolean; done: Promise<void> } = { done: Promise.resolve() };
  asked.done = loaded().then((answer) => { asked.answer = answer; });
  return asked;
}

const aMoment = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });

describe('whether the providers of this computer are loaded', () => {
  it('are not before loading has started', async () => {
    const { loaded } = computer();
    expect(await loaded()).toBe(false);
  });

  it('waits for the loading that is under way instead of saying no', async () => {
    const { barrier, loaded } = computer();
    const loading = load(barrier, ALICE);
    const asked = ask(loaded);
    await aMoment();
    expect(asked.answer).toBeUndefined();
    await loading.finish();
    await asked.done;
    expect(asked.answer).toBe(true);
    expect(await loaded()).toBe(true);
  });

  it('are not when loading ended without having loaded them', async () => {
    const { barrier, loaded } = computer();
    const loading = load(barrier, ALICE);
    const asked = ask(loaded);
    await loading.finish(false);
    await asked.done;
    expect(asked.answer).toBe(false);
    expect(await loaded()).toBe(false);
  });

  it('are not for an account that signed in while it was waiting', async () => {
    const { barrier, state, loaded } = computer();
    const loading = load(barrier, ALICE);
    const asked = ask(loaded);
    await aMoment();
    state.scope = BOB;
    await loading.finish();
    await asked.done;
    expect(asked.answer).toBe(false);
    expect(await loaded()).toBe(false);
    state.scope = ALICE;
    expect(await loaded()).toBe(true);
  });

  it('still are when the session of the same account is set up again, until the account really signs out', async () => {
    const { barrier, state, loaded } = computer();
    await load(barrier, ALICE).finish();
    state.scope = ALICE_AGAIN;
    expect(await loaded()).toBe(true);
    barrier.invalidateAdoption();
    expect(await loaded()).toBe(false);
  });

  it('are not while the account is being changed', async () => {
    const { barrier, state, loaded } = computer();
    await load(barrier, ALICE).finish();
    state.changingAccount = true;
    expect(await loaded()).toBe(false);
    state.changingAccount = false;
    expect(await loaded()).toBe(true);
  });
});
