import { tokenizeCode } from '@/session/codeHighlight';
import { expect, it, vi } from 'vitest';
import { startStallWork, timedStallWork } from './stallWork';
import { mobileRelayAuthCrypto } from '@/device-link/relayAuthCrypto';

vi.mock('expo-crypto', () => ({ getRandomBytes: (size: number) => new Uint8Array(size) }));

const idle = {
  home_restore: 0, home_build: 0, store_notify: 0, code_lex: 0, history_fit: 0, history_json: 0, history_fs: 0,
  history_compare: 0, react_render: NaN,
};

it('keeps nested message work out of the enclosing frame time and starts each interval at zero', () => {
  let now = 0;
  const work = startStallWork(() => now);
  const build = timedStallWork('messageBuildMs', () => { now += 350; });
  timedStallWork('frameHandleMs', () => { now += 1700; build(); })();
  expect(work.take()).toEqual({ ...idle, frameHandleMs: 1700, messageBuildMs: 350, cryptoMs: 0 });
  expect(work.take()).toEqual({ ...idle, frameHandleMs: 0, messageBuildMs: 0, cryptoMs: 0 });
  work.stop();
});

it('counts real link signatures', () => {
  let now = 0;
  const work = startStallWork(() => (now += 1));
  const seed = new Uint8Array(32).fill(7);
  const message = new Uint8Array([1, 2, 3]);
  const signature = mobileRelayAuthCrypto.ed25519Sign(seed, message);
  expect(mobileRelayAuthCrypto.ed25519Verify(mobileRelayAuthCrypto.ed25519PublicKey(seed), message, signature)).toBe(true);
  expect(work.take()).toEqual({ ...idle, frameHandleMs: 0, messageBuildMs: 0, cryptoMs: 2 });
  work.stop();
});

it('accounts for nested notifications once and restores the outer phase on throw', () => {
  let now = 0;
  const work = startStallWork(() => now);
  const failure = new Error('failed');
  const nested = timedStallWork('store_notify', () => { now += 13; throw failure; });
  const notify = timedStallWork('store_notify', () => { now += 17; nested(); });
  try {
    timedStallWork('frameHandleMs', () => {
      expect(notify).toThrow(failure);
      now += 7;
    })();
    expect(work.take()).toEqual({ ...idle, frameHandleMs: 7, messageBuildMs: 0, cryptoMs: 0, store_notify: 30 });
    expect(work.take()).toEqual({ ...idle, frameHandleMs: 0, messageBuildMs: 0, cryptoMs: 0 });
  } finally {
    work.stop();
  }
});

it('tracks code lexing separately from message construction', () => {
  let now = 0;
  const work = startStallWork(() => ++now);
  try {
    expect(tokenizeCode('const x = 1', 'ts')[0]?.kind).toBe('keyword');
    expect(work.take()).toMatchObject({ code_lex: 1, messageBuildMs: 0 });
  } finally {
    work.stop();
  }
});
