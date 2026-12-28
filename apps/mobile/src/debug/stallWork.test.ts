import { expect, it, vi } from 'vitest';
import { startStallWork, timedStallWork } from './stallWork';
import { mobileRelayAuthCrypto } from '@/device-link/relayAuthCrypto';

vi.mock('expo-crypto', () => ({ getRandomBytes: (size: number) => new Uint8Array(size) }));

it('keeps nested message work out of the enclosing frame time and starts each interval at zero', () => {
  let now = 0;
  const work = startStallWork(() => now);
  const build = timedStallWork('messageBuildMs', () => { now += 350; });
  timedStallWork('frameHandleMs', () => { now += 1700; build(); })();
  expect(work.take()).toEqual({ frameHandleMs: 1700, messageBuildMs: 350, cryptoMs: 0 });
  expect(work.take()).toEqual({ frameHandleMs: 0, messageBuildMs: 0, cryptoMs: 0 });
  work.stop();
});

it('counts real link signatures', () => {
  let now = 0;
  const work = startStallWork(() => (now += 1));
  const seed = new Uint8Array(32).fill(7);
  const message = new Uint8Array([1, 2, 3]);
  const signature = mobileRelayAuthCrypto.ed25519Sign(seed, message);
  expect(mobileRelayAuthCrypto.ed25519Verify(mobileRelayAuthCrypto.ed25519PublicKey(seed), message, signature)).toBe(true);
  expect(work.take()).toEqual({ frameHandleMs: 0, messageBuildMs: 0, cryptoMs: 2 });
  work.stop();
});
