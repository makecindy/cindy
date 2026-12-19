import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPersonalizationService, type PersonalizationOwner } from '../personalization-service.js';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-service-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('personalization service', () => {
  it('isolates owners and publishes only successful writes', async () => {
    let active: PersonalizationOwner = { dataOwnerId: 'a', ownerGeneration: 1 };
    const changed = vi.fn();
    const service = createPersonalizationService({ userDataDir: () => root, changed, assertOwner(owner) {
      if (owner.dataOwnerId !== active.dataOwnerId || owner.ownerGeneration !== active.ownerGeneration) throw new Error('OWNER_CHANGED');
    } });
    const a = { ...active };
    const initial = await service.migrate(a, 'first', () => {});
    await service.migrate(a, 'stale', () => {});
    expect(changed).toHaveBeenCalledTimes(1);
    const saved = await service.save(a, 'saved', initial.revision, () => {});
    expect(saved.value.userPrompt).toBe('saved');
    expect(changed).toHaveBeenCalledTimes(2);
    await expect(service.save(a, 'old', initial.revision, () => {})).rejects.toThrow();
    expect(changed).toHaveBeenCalledTimes(2);
    active = { dataOwnerId: 'b', ownerGeneration: 2 };
    expect(() => service.inspect(a, () => {})).toThrow('OWNER_CHANGED');
    expect((await service.migrate(active, 'second', () => {})).value.userPrompt).toBe('second');
    active = { dataOwnerId: 'a', ownerGeneration: 3 };
    expect(service.inspect(active, () => {})).toMatchObject({ status: 'ready', value: { userPrompt: 'saved' } });
  });

  it('checks caller authorization for every write', async () => {
    const owner = { dataOwnerId: 'a', ownerGeneration: 1 };
    const changed = vi.fn();
    const service = createPersonalizationService({ userDataDir: () => root, changed, assertOwner() {} });
    const initial = await service.migrate(owner, 'first', () => {});
    await expect(service.save(owner, 'denied', initial.revision, () => { throw new Error('REVOKED'); })).rejects.toThrow('REVOKED');
    expect(service.inspect(owner, () => {})).toMatchObject({ status: 'ready', value: { userPrompt: 'first' } });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('stores signed-out instructions separately from every account', async () => {
    const service = createPersonalizationService({ userDataDir: () => root, changed() {}, assertOwner() {} });
    const signedOut = { dataOwnerId: null, ownerGeneration: 1 };
    const account = { dataOwnerId: 'signed-out', ownerGeneration: 2 };
    await service.migrate(signedOut, 'local', () => {});
    await service.migrate(account, 'account', () => {});
    expect(service.inspect(signedOut, () => {})).toMatchObject({ status: 'ready', value: { userPrompt: 'local' } });
    expect(service.inspect(account, () => {})).toMatchObject({ status: 'ready', value: { userPrompt: 'account' } });
  });
});
