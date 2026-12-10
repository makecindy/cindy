import { describe, expect, it, vi } from 'vitest';
import { createDelegatedPersonalization } from '../personalization-host-client.js';
import type { HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureUserDataDir } from '../../userDataPath.js';
import { readDeviceAccessProof } from '../../device-link/deviceAccessFence.js';

describe('delegated personalization owner binding', () => {
  it('uses the Host owner generation for reads and migration', async () => {
    const hostOwner = { dataOwnerId: 'alice', ownerGeneration: 42 };
    const desktopOwner = { dataOwnerId: 'alice', ownerGeneration: 3 };
    const invoke = vi.fn(async (_entry: HostIpcEntry, _args: readonly unknown[]) => ({ initialized: true, userPrompt: 'legacy', revision: 'host-rev', acceptsLegacy: false }));
    const client = createDelegatedPersonalization({ invoke }, () => hostOwner, () => false);
    await expect(client.inspect(desktopOwner)).resolves.toMatchObject({ userPrompt: 'legacy', revision: 'host-rev' });
    await client.migrate(desktopOwner, 'legacy');
    expect(invoke.mock.calls.map(([entry, args]) => [entry.channel, args])).toEqual([
      ['personalization:get', [hostOwner]], ['personalization:migrate', [hostOwner, 'legacy']],
    ]);
  });

  it('rejects an account change while the Host request is in flight', async () => {
    let hostOwner = { dataOwnerId: 'alice', ownerGeneration: 42 };
    let release!: (value: unknown) => void;
    const invoke = vi.fn(() => new Promise<unknown>(resolve => { release = resolve; }));
    const client = createDelegatedPersonalization({ invoke }, () => hostOwner, () => false);
    const read = client.inspect({ dataOwnerId: 'alice', ownerGeneration: 3 });
    hostOwner = { dataOwnerId: 'bob', ownerGeneration: 43 };
    release({ initialized: true, userPrompt: 'private', revision: 'r', acceptsLegacy: false });
    await expect(read).rejects.toThrow('OWNER_CHANGED');
  });

  it('does not send requests for a mismatched or pending owner', async () => {
    const invoke = vi.fn();
    const mismatched = createDelegatedPersonalization({ invoke }, () => ({ dataOwnerId: 'bob', ownerGeneration: 2 }), () => false);
    await expect(mismatched.inspect({ dataOwnerId: 'alice', ownerGeneration: 1 })).rejects.toThrow('OWNER_CHANGED');
    const pending = createDelegatedPersonalization({ invoke }, () => ({ dataOwnerId: 'alice', ownerGeneration: 2 }), () => true);
    await expect(pending.migrate({ dataOwnerId: 'alice', ownerGeneration: 1 }, 'old')).rejects.toThrow('OWNER_CHANGED');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('proves the Host shares the profile before sending the device authorization and cleans up the proof', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-proof-'));
    configureUserDataDir(root);
    const owner = { dataOwnerId: 'alice', ownerGeneration: 2 };
    const invoke = vi.fn(async (entry: HostIpcEntry, args: readonly unknown[]) => {
      if (entry.channel === 'personalization:profile-proof') return { proof: readDeviceAccessProof(root, args[1] as string) };
      expect(entry.channel).toBe('personalization:device-save');
      expect(args.slice(1, 5)).toEqual(['next', 'revision', 'peer', 'epoch']);
      expect(readDeviceAccessProof(root, args[5] as string)).toMatch(/^[a-f0-9]{64}$/);
      return { initialized: true, userPrompt: 'next', revision: 'next-revision', acceptsLegacy: false };
    });
    try {
      const client = createDelegatedPersonalization({ invoke }, () => owner, () => false);
      await expect(client.save(owner, 'next', 'revision', { controller: 'peer', epoch: 'epoch' })).resolves.toMatchObject({ userPrompt: 'next' });
      expect(fs.readdirSync(root)).toEqual([]);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('rejects a Host attached to a different profile without issuing a save', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-proof-'));
    configureUserDataDir(root);
    const owner = { dataOwnerId: 'alice', ownerGeneration: 2 };
    const invoke = vi.fn(async () => ({ proof: 'not-the-local-proof' }));
    try {
      const client = createDelegatedPersonalization({ invoke }, () => owner, () => false);
      await expect(client.save(owner, 'next', 'revision', { controller: 'peer', epoch: 'epoch' })).rejects.toThrow('PERSONALIZATION_PROFILE_MISMATCH');
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(fs.readdirSync(root)).toEqual([]);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
