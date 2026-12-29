import { expect, it } from 'vitest';
import { createProviderPartition, type ProviderOperation } from '../m7ProviderPartition.js';

function fixture() {
  let active = true;
  const calls: string[] = [];
  const pending = { status: 'unavailable', error: 'bailian-confirmation-required',
    bailianCodingBinding: { state: 'pending', confirmationId: 'internal' } } as const;
  const document = {};
  const scope: ProviderOperation = {
    document, caller: 'window', signal: new AbortController().signal, admission: {}, holdGeneration: 0,
    target: { document, senderId: 1, profile: 'test', owner: 'A', ownerGeneration: 1, partition: {}, bindingGeneration: 1 },
    assertCurrent() { if (!active) throw new Error('old'); },
    assertDelivery() { if (!active) throw new Error('old'); },
  };
  const partition = createProviderPartition({
    source: (_target, input) => input.providerId === 'q' ? 'qianfan' : 'bailian',
    async read() { return pending; },
    async bailian(s, id, action, confirmation) {
      await Promise.resolve();
      s.assertCurrent();
      calls.push([action, id, confirmation].join('/'));
      return action === 'connect' ? pending : { status: 'unsupported' };
    },
    async qianfan(s, id, action) {
      await Promise.resolve();
      s.assertCurrent();
      calls.push([action, id].join('/'));
      return { status: 'unavailable', error: 'auth' };
    },
  });
  const connect = async () => {
    const result = await partition.connection(scope, 'bailian', { providerId: 'b', action: 'connect' });
    if (result.bailianCodingBinding?.state !== 'pending') throw new Error('missing ticket');
    return result.bailianCodingBinding.confirmationId;
  };
  const confirm = (sender: ProviderOperation, confirmationId: string) =>
    partition.connection(sender, 'bailian', { providerId: 'b', action: 'confirm', confirmationId });
  return { scope, calls, partition, connect, confirm, retire() { active = false; } };
}

it('pins the ticket to the initiating document, admission and partition across connect and confirm', async () => {
  const { connect, confirm, partition, calls, scope } = fixture();
  const id = await connect();
  expect(id).not.toBe('internal');
  for (const target of [{ senderId: 2 }, { document: {} }, { partition: {} }, { ownerGeneration: 2 }, { bindingGeneration: 2 }]) {
    const other = { ...scope, target: { ...scope.target, ...target } };
    await expect(confirm(other, id)).rejects.toThrow();
    expect(await partition.usage(other, { providerId: 'b' })).toEqual({ status: 'unsupported' });
  }
  await expect(confirm({ ...scope, admission: {} }, id)).rejects.toThrow();
  await expect(confirm({ ...scope, holdGeneration: 1 }, id)).rejects.toThrow();
  await confirm(scope, id);
  await expect(confirm(scope, id)).rejects.toThrow();
  expect(calls).toEqual(['connect/b/', 'confirm/b/internal']);
});

it('invalidates a pending confirmation on disconnect and prevents cross-provider routing', async () => {
  const { connect, confirm, partition, calls, scope } = fixture();
  const id = await connect();
  await partition.connection(scope, 'bailian', { providerId: 'b', action: 'disconnect' });
  await expect(confirm(scope, id)).rejects.toThrow();
  await expect(partition.connection(scope, 'qianfan', { providerId: 'b', action: 'disconnect' })).rejects.toThrow();
  expect(calls).toEqual(['connect/b/', 'disconnect/b/']);
});

it('allows only the latest Qianfan action to dispatch and rechecks a retired document', async () => {
  const { calls, partition, scope, retire } = fixture();
  const run = (action: 'connect' | 'disconnect') => partition.connection(scope, 'qianfan', { providerId: 'q', action });
  const first = run('connect');
  const second = run('disconnect');
  await expect(first).rejects.toThrow();
  expect(await second).toMatchObject({ status: 'unavailable', dashboardUrl: expect.any(String) });
  await run('connect');
  const stale = run('disconnect');
  retire();
  await expect(stale).rejects.toThrow();
  expect(calls).toEqual(['disconnect/q', 'connect/q']);
});

it('keeps a Bailian confirmation and its in-flight action independent of Qianfan actions in the same window', async () => {
  const { connect, confirm, partition, calls, scope } = fixture();
  const id = await connect();
  await partition.connection(scope, 'qianfan', { providerId: 'q', action: 'connect' });
  await confirm(scope, id);
  const bailian = partition.connection(scope, 'bailian', { providerId: 'b', action: 'disconnect' });
  const qianfan = partition.connection(scope, 'qianfan', { providerId: 'q', action: 'disconnect' });
  await expect(bailian).resolves.toEqual({ status: 'unsupported' });
  await expect(qianfan).resolves.toMatchObject({ status: 'unavailable' });
  expect(calls.slice(0, 3)).toEqual(['connect/b/', 'connect/q', 'confirm/b/internal']);
  expect(calls.slice(3).sort()).toEqual(['disconnect/b/', 'disconnect/q']);
});
