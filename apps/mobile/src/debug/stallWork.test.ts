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
  expect(work.take()).toEqual({ ...idle, frameHandleMs: 1700, messageBuildMs: 350, cryptoMs: 0,
    longestCallMs: { frameHandleMs: 1700, messageBuildMs: 350 } });
  expect(work.take()).toEqual({ ...idle, frameHandleMs: 0, messageBuildMs: 0, cryptoMs: 0, longestCallMs: {} });
  work.stop();
});

it('counts real link signatures', () => {
  let now = 0;
  const work = startStallWork(() => (now += 1));
  const seed = new Uint8Array(32).fill(7);
  const message = new Uint8Array([1, 2, 3]);
  const signature = mobileRelayAuthCrypto.ed25519Sign(seed, message);
  expect(mobileRelayAuthCrypto.ed25519Verify(mobileRelayAuthCrypto.ed25519PublicKey(seed), message, signature)).toBe(true);
  expect(work.take()).toEqual({ ...idle, frameHandleMs: 0, messageBuildMs: 0, cryptoMs: 2, longestCallMs: { cryptoMs: 1 } });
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
    expect(work.take()).toEqual({ ...idle, frameHandleMs: 7, messageBuildMs: 0, cryptoMs: 0, store_notify: 30,
      longestCallMs: { frameHandleMs: 7, store_notify: 30 } });
    expect(work.take()).toEqual({ ...idle, frameHandleMs: 0, messageBuildMs: 0, cryptoMs: 0, longestCallMs: {} });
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

it('tells one stuck call from many short ones that add up to the same phase total', () => {
  let now = 0;
  const work = startStallWork(() => now);
  const touchFile = timedStallWork('history_fs', (ms: number) => { now += ms; });
  try {
    touchFile(6000);
    for (let call = 0; call < 5; call += 1) touchFile(100);
    expect(work.take()).toMatchObject({ history_fs: 6500, longestCallMs: { history_fs: 6000 } });
    for (let call = 0; call < 65; call += 1) touchFile(100);
    expect(work.take()).toMatchObject({ history_fs: 6500, longestCallMs: { history_fs: 100 } });
  } finally {
    work.stop();
  }
});

it('leaves time spent in other phases out of the longest call', () => {
  let now = 0;
  const work = startStallWork(() => now);
  const lex = timedStallWork('code_lex', () => { now += 900; });
  const render = timedStallWork('react_render', () => { now += 40; lex(); lex(); now += 60; });
  try {
    render();
    expect(work.take()?.longestCallMs).toEqual({ react_render: 100, code_lex: 900 });
  } finally {
    work.stop();
  }
});
