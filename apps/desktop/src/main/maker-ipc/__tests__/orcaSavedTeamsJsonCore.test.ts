import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { dataOwnerStorageKey, ownerScopedPath } from '../../dataOwnerPath';
import { createOrcaSavedTeamsIpc } from '../orcaSavedTeamsIpcCore';
import { createOrcaSavedTeamsJsonService } from '../orcaSavedTeamsJsonCore';

const add = {
  kind: 'add', name: 'Review', members: [{ role: 'reviewer', agent: 'codex', model: '', providerId: null }],
} as const;
const dirs: string[] = [];

async function fixture() {
  const profileDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'orca-saved-teams-')));
  dirs.push(profileDir);
  const file = (id = 'first') => ownerScopedPath(profileDir, id, 'orca-saved-teams.json');
  let stamp = { dataOwnerId: 'first', ownerGeneration: 1 };
  const owner = () => stamp;
  const getService = () => createOrcaSavedTeamsJsonService({ profileDir, owner, canImport: true });
  return {
    file, service: getService()()!,
    ipc: createOrcaSavedTeamsIpc({ service: getService(), owner, allowImport: true }),
    requestOwner: () => ({ scope: dataOwnerStorageKey(stamp.dataOwnerId), generation: stamp.ownerGeneration }),
    switchAccount: (dataOwnerId: string) => { stamp = { dataOwnerId, ownerGeneration: stamp.ownerGeneration + 1 }; },
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

it.each([
  ['unparseable JSON', Buffer.from('{')],
  ['invalid UTF-8', Buffer.from([0xff])],
  ['unknown version', Buffer.from('{"version":2,"snapshot":{"revision":0,"favorites":[],"legacyImport":null}}')],
  ['invalid snapshot', Buffer.from('{"version":1,"snapshot":{"revision":0,"favorites":[],"legacyImport":{"importedCount":1}}}')],
])('refuses reads and writes for %s without touching the file', async (_name, broken) => {
  const { file, service } = await fixture();
  await fs.mkdir(path.dirname(file()), { recursive: true });
  await fs.writeFile(file(), broken);
  expect(await service.get()).toEqual({ ok: false, reason: 'storage-unavailable' });
  expect(await service.apply(add)).toEqual({ ok: false, reason: 'storage-unavailable' });
  expect(await fs.readFile(file())).toEqual(broken);
  expect(await fs.readdir(path.dirname(file()))).toEqual(['orca-saved-teams.json']);
});

it('keeps the original bytes when the final replace fails after the backup', async () => {
  const { service, file } = await fixture();
  expect(await service.apply(add)).toMatchObject({ ok: true });
  const original = await fs.readFile(file());
  const rename = fs.rename.bind(fs);
  const replace = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (to === file()) throw Object.assign(new Error('Injected filesystem failure'), { code: 'EIO' });
    return rename(from, to);
  });
  expect(await service.apply({ ...add, name: 'Test' })).toEqual({ ok: false, reason: 'storage-unavailable' });
  expect(replace.mock.calls.map(([, target]) => target)).toEqual([`${file()}.bak`, file(),
  ]);
  expect(await fs.readFile(file())).toEqual(original);
  expect(await fs.readFile(`${file()}.bak`)).toEqual(original);
  expect((await fs.readdir(path.dirname(file()))).sort()).toEqual(['orca-saved-teams.json', 'orca-saved-teams.json.bak']);
});

it('reads a manually restored backup and never replaces a missing primary while a backup exists', async () => {
  const { file, service } = await fixture();
  const original = await service.apply(add);
  expect(original).toMatchObject({ ok: true });
  expect(await service.apply({ ...add, name: 'Newer team' })).toMatchObject({ ok: true });
  await fs.rename(file(), `${file()}.damaged`);
  const backup = await fs.readFile(`${file()}.bak`);
  expect(await service.get()).toEqual({ ok: false, reason: 'storage-unavailable' });
  expect(await service.apply(add)).toEqual({ ok: false, reason: 'storage-unavailable' });
  expect(await fs.readFile(`${file()}.bak`)).toEqual(backup);
  await expect(fs.stat(file())).rejects.toHaveProperty('code', 'ENOENT');
  await fs.copyFile(`${file()}.bak`, file());
  if (!original.ok) throw new Error(original.reason);
  expect(await service.get()).toEqual({ ok: true, canImport: true, snapshot: original.snapshot });
});

it('serializes writers and returns conflict for a stale entry revision without changing disk', async () => {
  const { file, ipc, requestOwner, service } = await fixture();
  const first = await service.apply(add);
  if (!first.ok) throw new Error(first.reason);
  const mutation = { kind: 'rename', id: first.valueId!, expectedRevision: 1, name: 'First edit' } as const;
  const results = await Promise.all([service.apply(mutation), ipc.apply(requestOwner(), { ...mutation, name: 'Second edit' })]);
  expect(results.filter(result => result.ok)).toHaveLength(1);
  expect(results.filter(result => !result.ok)).toEqual([{ ok: false, reason: 'conflict' }]);
  const main = await fs.readFile(file());
  const backup = await fs.readFile(`${file()}.bak`);
  expect(await ipc.apply(requestOwner(), mutation)).toEqual({ ok: false, reason: 'conflict' });
  expect(await fs.readFile(file())).toEqual(main);
  expect(await fs.readFile(`${file()}.bak`)).toEqual(backup);
});

it('rejects stale and in-flight writes after an account switch and keeps both accounts isolated', async () => {
  const { file, ipc, requestOwner, switchAccount } = await fixture();
  const firstOwner = requestOwner();
  expect(await ipc.apply(firstOwner, add)).toMatchObject({ ok: true });
  const firstBytes = await fs.readFile(file());
  const pending = ipc.apply(firstOwner, { ...add, name: 'Old pending change' });
  switchAccount('second');
  expect(await pending).toEqual({ ok: false, reason: 'owner-changed' });
  expect(await ipc.get(firstOwner)).toEqual({ ok: false, reason: 'owner-changed' });
  expect(await ipc.get(requestOwner())).toMatchObject({ ok: true, snapshot: { favorites: [] } });
  expect(await ipc.apply(requestOwner(), { ...add, name: 'Second account' })).toMatchObject({ ok: true });
  expect(await fs.readFile(file())).toEqual(firstBytes);
  const secondBytes = await fs.readFile(file('second'));
  switchAccount('first');
  expect(await ipc.get(requestOwner())).toMatchObject({ ok: true, snapshot: { favorites: [{ name: 'Review' }] } });
  expect(await fs.readFile(file('second'))).toEqual(secondBytes);
});

it('rechecks request admission after preparing the replacement rather than overwriting during a hold', async () => {
  const { file, ipc, requestOwner } = await fixture();
  expect(await ipc.apply(requestOwner(), add)).toMatchObject({ ok: true });
  const original = await fs.readFile(file());
  const rename = fs.rename.bind(fs);
  let held = false;
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    await rename(from, to);
    if (to === `${file()}.bak`) held = true;
  });
  expect(await ipc.apply(requestOwner(), add, () => {
    if (held) throw new Error('Profile in hold');
  })).toEqual({ ok: false, reason: 'storage-unavailable' });
  expect(held).toBe(true);
  expect(await fs.readFile(file())).toEqual(original);
});
