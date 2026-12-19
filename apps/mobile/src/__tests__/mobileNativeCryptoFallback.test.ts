import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toBase64Url } from '@cindy/agent-net/portable';

const nativeState = vi.hoisted(() => ({
  create: vi.fn(),
  command: vi.fn(),
  destroy: vi.fn(),
  mediaEncryptBytes: undefined as undefined | ReturnType<typeof vi.fn>,
  mediaEncryptFileChunk: undefined as undefined | ReturnType<typeof vi.fn>,
  sha256File: undefined as undefined | ReturnType<typeof vi.fn>,
  sha256Bytes: undefined as undefined | ReturnType<typeof vi.fn>,
  md5Bytes: undefined as undefined | ReturnType<typeof vi.fn>,
  accountId: 'user-1',
  generation: 1,
}));

vi.mock('expo-crypto', () => ({ getRandomBytes: (size: number) => new Uint8Array(size) }));
vi.mock('@/auth/secureStorage', () => ({ getSecureItem: async () => null, setSecureItem: async () => {} }));
vi.mock('@/config/env', () => ({ getOfficialAgentNetApiBaseUrl: () => 'https://agent-net.example.test' }));
vi.mock('@/device-link/selfHostedRelay', () => ({ completeSelfHostedAgentNetMembership: vi.fn() }));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({ getActiveSelfHostedRelay: () => null, getSelfHostedRelayRouteGeneration: () => 0 }));
vi.mock('../../modules/cindy-agent-net/src', () => ({
  agentNetNative: {
    create: (...args: unknown[]) => nativeState.create(...args),
    command: (...args: unknown[]) => nativeState.command(...args),
    destroy: (...args: unknown[]) => nativeState.destroy(...args),
    get mediaEncryptBytes() { return nativeState.mediaEncryptBytes; },
    get mediaEncryptFileChunk() { return nativeState.mediaEncryptFileChunk; },
    get sha256File() { return nativeState.sha256File; },
    get sha256Bytes() { return nativeState.sha256Bytes; },
    get md5Bytes() { return nativeState.md5Bytes; },
  },
}));

vi.mock('@/auth/authOwnerGeneration', () => ({
  getMobileAuthOwner: () => ({ accountId: nativeState.accountId, accountKey: nativeState.accountId, generation: nativeState.generation }),
  isMobileAuthOwnerCurrent: (owner: { accountId: string; generation: number }) =>
    owner.accountId === nativeState.accountId && owner.generation === nativeState.generation,
  subscribeMobileAuthOwner: () => () => {},
}));

import { MobileAgentNetEngine } from '@/device-link/agentNetNative';
import { mobileAgentNetMd5, mobileAgentNetSha256Base64Url } from '@/device-link/agentNetIdentity';

describe('MobileAgentNetEngine native crypto/hash capability probing and fallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    nativeState.accountId = 'user-1';
    nativeState.generation = 1;
    nativeState.mediaEncryptBytes = undefined;
    nativeState.mediaEncryptFileChunk = undefined;
    nativeState.sha256File = undefined;
    nativeState.sha256Bytes = undefined;
    nativeState.md5Bytes = undefined;
    nativeState.create.mockResolvedValue('handle-1');
    nativeState.command.mockResolvedValue(JSON.stringify({
      ok: true,
      value: { deviceId: 'phone-1', signingKey: 'sig', transportKey: 'tx', udpPort: null },
    }));
    nativeState.destroy.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exposes native mediaEncrypt and hash helpers when present in native module', async () => {
    const cipherBytes = new Uint8Array([9, 8, 7, 6]);
    const fileCipher = new Uint8Array([1, 2, 3, 4]);
    const sha32 = new Uint8Array(createHash('sha256').update(Buffer.alloc(8192, 0x42)).digest());
    const md516 = new Uint8Array(createHash('md5').update(Buffer.alloc(8192, 0x42)).digest());

    nativeState.mediaEncryptBytes = vi.fn(async () => cipherBytes);
    nativeState.mediaEncryptFileChunk = vi.fn(async () => fileCipher);
    nativeState.sha256File = vi.fn(async () => ({ sha256: 'a'.repeat(64), bytesRead: 100 }));
    nativeState.sha256Bytes = vi.fn(async () => sha32);
    nativeState.md5Bytes = vi.fn(async () => md516);

    const engine = await MobileAgentNetEngine.create(
      { seed: 'seed', context: 'ctx', deviceId: 'phone-1', udp: false },
      () => {},
    );
    try {
      expect(typeof engine.mediaEncryptBytes).toBe('function');
      expect(typeof engine.mediaEncryptFileChunk).toBe('function');

      const plain = new Uint8Array([1, 2, 3]);
      await expect(engine.mediaEncryptBytes!(5, plain)).resolves.toEqual(cipherBytes);
      expect(nativeState.mediaEncryptBytes).toHaveBeenCalledExactlyOnceWith('handle-1', 5, plain);

      await expect(engine.mediaEncryptFileChunk!(5, 'file:///tmp/a.bin', 0, 1024)).resolves.toEqual(fileCipher);
      expect(nativeState.mediaEncryptFileChunk).toHaveBeenCalledExactlyOnceWith('handle-1', 5, 'file:///tmp/a.bin', 0, 1024);

      expect(MobileAgentNetEngine.supportsSha256File()).toBe(true);
      expect(MobileAgentNetEngine.supportsSha256Bytes()).toBe(true);
      expect(MobileAgentNetEngine.supportsMd5Bytes()).toBe(true);
      await expect(MobileAgentNetEngine.sha256File('file:///tmp/a.bin', 100)).resolves.toEqual({ sha256: 'a'.repeat(64), bytesRead: 100 });

      const big = new Uint8Array(8192).fill(0x42);
      await expect(mobileAgentNetSha256Base64Url(big)).resolves.toBe(toBase64Url(sha32));
      await expect(mobileAgentNetMd5(big)).resolves.toEqual(md516);
      expect(nativeState.sha256Bytes).toHaveBeenCalledOnce();
      expect(nativeState.md5Bytes).toHaveBeenCalledOnce();

      const small = new Uint8Array(128).fill(0x41);
      const smallSha = mobileAgentNetSha256Base64Url(small);
      const smallMd5 = mobileAgentNetMd5(small);
      expect(typeof smallSha).toBe('string');
      expect(smallMd5).toBeInstanceOf(Uint8Array);
      expect(nativeState.sha256Bytes).toHaveBeenCalledOnce();
      expect(nativeState.md5Bytes).toHaveBeenCalledOnce();
    } finally {
      await engine.destroy();
    }
  });

  it('gracefully degrades to undefined/null and @noble/hashes on older native binaries', async () => {
    const engine = await MobileAgentNetEngine.create(
      { seed: 'seed', context: 'ctx', deviceId: 'phone-1', udp: false },
      () => {},
    );
    try {
      expect(engine.mediaEncryptBytes).toBeUndefined();
      expect(engine.mediaEncryptFileChunk).toBeUndefined();
      expect(MobileAgentNetEngine.supportsSha256File()).toBe(false);
      expect(MobileAgentNetEngine.supportsSha256Bytes()).toBe(false);
      expect(MobileAgentNetEngine.supportsMd5Bytes()).toBe(false);
      await expect(MobileAgentNetEngine.sha256File('file:///tmp/a.bin', 100)).resolves.toBeNull();
      await expect(MobileAgentNetEngine.sha256Bytes(new Uint8Array(8))).resolves.toBeNull();
      await expect(MobileAgentNetEngine.md5Bytes(new Uint8Array(8))).resolves.toBeNull();

      const big = new Uint8Array(8192).fill(0x23);
      const expectedSha = toBase64Url(createHash('sha256').update(big).digest());
      const expectedMd5 = new Uint8Array(createHash('md5').update(big).digest());
      expect(mobileAgentNetSha256Base64Url(big)).toBe(expectedSha);
      expect(mobileAgentNetMd5(big)).toEqual(expectedMd5);
    } finally {
      await engine.destroy();
    }
  });

  it('destroys engine and rejects if auth owner changes during native mediaEncryptFileChunk', async () => {
    nativeState.mediaEncryptFileChunk = vi.fn(async () => {
      nativeState.generation = 2;
      return new Uint8Array([1, 2, 3, 4]);
    });

    const engine = await MobileAgentNetEngine.create(
      { seed: 'seed', context: 'ctx', deviceId: 'phone-1', udp: false },
      () => {},
    );

    await expect(engine.mediaEncryptFileChunk!(1, 'file:///tmp/a.bin', 0, 16)).rejects.toThrow('AGENT_NET_OWNER_CHANGED');
    expect(nativeState.destroy).toHaveBeenCalledWith('handle-1');
  });
});
