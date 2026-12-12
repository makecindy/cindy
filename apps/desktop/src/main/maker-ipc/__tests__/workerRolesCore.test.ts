import { describe, expect, it } from 'vitest';
import { createOrcaWorkerSettings, checkedWorkerRoles, changeWorkerRoles, initialWorkerRoles, workerRolesCommands, type WorkerRolesIdentity } from '../workerRolesCore';

function fixture() {
  const stamp = { dataOwnerId: 'account-a', ownerGeneration: 7 };
  let caller: WorkerRolesIdentity | null = {
    kind: 'trusted-window', sharedTask: false, connection: {}, owner: { ...stamp }, assertCurrent() {},
  };
  let snapshot = initialWorkerRoles(null);
  let reads = 0, writes = 0, mirrors = 0;
  let afterRead = () => {};
  const commands = workerRolesCommands({
    captureCaller: () => caller, owner: () => stamp, held: () => false, holdGeneration: () => 1,
    boundaryPending: () => false, captureWrite: () => () => {},
    storage: () => ({
      async read(check) { check(); reads++; afterRead(); return snapshot; },
      async apply(operation, check) { check(); writes++; return snapshot = changeWorkerRoles(snapshot, operation); },
    }),
    mirror: () => { mirrors++; },
  });
  return { ...commands, stamp, setCaller(value: typeof caller) { caller = value; },
    afterRead(fn: () => void) { afterRead = fn; }, get counts() { return [reads, writes, mirrors]; } };
}

describe('owner Worker roles', () => {
  it('validates bounded wire mutations before storage and preserves choices and the legacy reply', async () => {
    const f = fixture();
    for (const raw of [null, [], { kind: 'remember', role: 'a', task: 1 }, { kind: 'forget', role: '__proto__' },
      { kind: 'remember', role: 'a', task: 'a'.repeat(2001) }, { kind: 'remember', role: 'a', permission: 'root' },
      JSON.parse('{"kind":"forget","role":"ok","__proto__":{}}'), Object.create({ kind: 'forget', role: 'role' })]) {
      await expect(f.apply(null, raw)).rejects.toThrow();
    }
    await expect(f.get(null, 'unexpected')).rejects.toThrow();
    expect(f.counts).toEqual([0, 0, 0]);
    expect(() => checkedWorkerRoles({ roles: Array.from({ length: 33 }, (_, i) => ({ role: String(i) })) })).toThrow();
    expect(() => checkedWorkerRoles({ roles: [{ role: 'a' }, { role: 'a' }] })).toThrow();
    const role = { kind: 'remember', role: 'author', permission: 'auto', task: 'draft', modelGroup: 'group',
      choice: { agent: 'pi', modelGroup: 'group' } };
    expect(await f.apply(null, role)).toEqual({ ok: true });
    expect(await f.get(null)).toMatchObject({ roles: [{ role: 'author', permission: 'auto', task: 'draft', modelGroup: 'group' },
      { role: 'reviewer' }, { role: 'developer' }, { role: 'tester' }], defaults: { modelGroup: 'group' } });
    await f.apply(null, { kind: 'forget', role: 'author' });
    expect((await f.get(null)).roles.some(r => r.role === 'author')).toBe(false);
  });

  it('denies an unauthenticated, shared-task or foreign caller before reading or writing', async () => {
    const f = fixture();
    for (const identity of [null, { kind: 'paired-device' as const, sharedTask: true, connection: {}, owner: f.stamp, assertCurrent() {} },
      { kind: 'paired-device' as const, sharedTask: false, connection: {}, owner: { ...f.stamp, dataOwnerId: 'b' }, assertCurrent() {} }]) {
      f.setCaller(identity);
      await expect(f.get(null)).rejects.toThrow();
      await expect(f.apply(null, { kind: 'forget', role: 'reviewer' })).rejects.toThrow();
    }
    expect(f.counts).toEqual([0, 0, 0]);
  });

  it('refuses read delivery after replacement of the original paired connection', async () => {
    const f = fixture();
    const original: WorkerRolesIdentity = { kind: 'paired-device', connection: {}, sharedTask: false, owner: f.stamp, assertCurrent() {} };
    f.setCaller(original);
    f.afterRead(() => f.setCaller({ ...original, connection: {} }));
    await expect(f.get(null)).rejects.toThrow();
    expect(f.counts).toEqual([1, 0, 0]);
  });
});

it('reopens the account file after a no-window paired-device operation', async () => {
  const fs = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'worker-roles-desktop-'));
  try {
    const owner = { dataOwnerId: 'a', ownerGeneration: 1 };
    const peer: WorkerRolesIdentity = { kind: 'paired-device', owner, connection: {}, sharedTask: false, assertCurrent() {} };
    const ports = { captureCaller: () => peer, owner: () => owner, held: () => false, boundaryPending: () => false,
      holdGeneration: () => 1, captureWrite: () => () => {}, storage: () => createOrcaWorkerSettings(dir, dir).workerRoles };
    const roles = workerRolesCommands(ports);
    expect(await roles.apply(peer, { kind: 'remember', role: 'phone' })).toEqual({ ok: true });
    const file = path.join(dir, 'orca-worker-creation.json');
    const saved = await fs.readFile(file);
    expect((await roles.get(peer)).roles[0]?.role).toBe('phone');
    expect(await fs.readFile(file)).toEqual(saved);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
