import { expect, it, vi } from 'vitest';
import { dataOwnerStorageKey } from '../../dataOwnerPath';
import { createOrcaSavedTeamsService } from '../orcaSavedTeamsCore';
import { createOrcaSavedTeamsIpc } from '../orcaSavedTeamsIpcCore';
import { createMemoryOrcaSavedTeamsRepository } from '../../../test/orcaSavedTeamsMemory';

const members = [{ role: 'reviewer', agent: 'codex', model: '', providerId: null }] as const;

function setup(canImport = false) {
  const repository = createMemoryOrcaSavedTeamsRepository();
  const onChange = vi.fn();
  let current = true;
  const service = createOrcaSavedTeamsService({ repository, current: () => current, canImport, onChange });
  return { service, onChange, repository, switchOwner: () => { current = false; } };
}

it('allows duplicate names and checks each entry revision inside the repository transaction', async () => {
  const { service, onChange } = setup();
  const first = await service.apply({ kind: 'add', name: 'Review', members });
  const second = await service.apply({ kind: 'add', name: 'Review', members });
  if (!first.ok || !second.ok) throw new Error('Unable to seed favorites');
  const id = first.valueId;
  expect(second.snapshot.favorites.map(team => team.id)).toEqual([second.valueId, id]);
  const results = await Promise.all([
    service.apply({ kind: 'rename', id, expectedRevision: 1, name: 'New title' }),
    service.apply({ kind: 'delete', id, expectedRevision: 1 }),
  ]);
  expect(results).toEqual([expect.objectContaining({ ok: true }), { ok: false, reason: 'conflict' }]);
  expect(await service.get()).toMatchObject({ snapshot: { favorites: [
    { id: second.valueId, revision: 2, name: 'Review' },
    { id, revision: 3, name: 'New title' },
  ] } });
  expect(onChange.mock.calls).toEqual([[1], [2], [3]]);
});

it('applies the size and field limits without dropping any members or writing partial data', async () => {
  const { service, repository, onChange } = setup(true);
  expect(await service.apply({ kind: 'add', name: 'x'.repeat(121), members })).toEqual({ ok: false, reason: 'invalid-input' });
  expect(await service.apply({ kind: 'add', name: 'Review', members: Array(21).fill(members[0]) })).toEqual({ ok: false, reason: 'invalid-input' });
  expect(await service.apply({ kind: 'add', name: 'Review', members: [{ ...members[0], initialTask: 'Not a template field' }] }))
    .toEqual({ ok: false, reason: 'invalid-input' });
  const raw = JSON.stringify({ version: 1, favorites: Array.from({ length: 50 }, (_, index) => ({
    id: String(index), name: 'Review', createdAt: index, members,
  })) });
  expect(await service.apply({ kind: 'import', source: { kind: 'present', raw } })).toMatchObject({ ok: true });
  expect(await service.apply({ kind: 'add', name: 'One too many', members })).toEqual({ ok: false, reason: 'limit' });
  expect((await repository.read()).favorites.map(team => team.id)).toEqual(Array.from({ length: 50 }, (_, index) => String(index)));
  expect(onChange).toHaveBeenCalledExactlyOnceWith(1);
});

it('rejects a queued write after the account switches before acquiring the transaction', async () => {
  const { service, switchOwner, repository } = setup();
  const pending = service.apply({ kind: 'add', name: 'Old account', members });
  switchOwner();
  expect(await pending).toEqual({ ok: false, reason: 'owner-changed' });
  expect(await repository.read()).toMatchObject({ favorites: [], revision: 0 });
});

it('checks the hashed scope and generation and disables legacy import over the Host contract', async () => {
  const { service, repository } = setup(true);
  const ipc = createOrcaSavedTeamsIpc({
    owner: () => ({ dataOwnerId: 'active', ownerGeneration: 4 }), service: () => service, allowImport: false,
  });
  const owner = { scope: dataOwnerStorageKey('active'), generation: 4 };
  expect(await ipc.get({ ...owner, generation: 3 })).toEqual({ ok: false, reason: 'owner-changed' });
  expect(await ipc.get({ ...owner, scope: dataOwnerStorageKey('other') })).toEqual({ ok: false, reason: 'owner-changed' });
  expect(await ipc.get(owner)).toMatchObject({ ok: true, canImport: false });
  expect(await ipc.apply(owner, { kind: 'import', source: { kind: 'missing' } })).toEqual({ ok: false, reason: 'import-not-allowed' });
  expect(await repository.read()).toMatchObject({ legacyImport: null, revision: 0 });
});
