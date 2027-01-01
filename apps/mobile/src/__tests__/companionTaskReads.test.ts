import { expect, it, vi } from 'vitest';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { readCompanionTask } from '@/session/companionTaskReads';

const batches = (invoke: { mock: { calls: unknown[][] } }) => invoke.mock.calls.map(([, , args]) => (args as [string[]])[0]);
const owningComputer = () => vi.fn(async (_device: string, _channel: string, args: unknown[]) =>
  (args as [string[]])[0].map((id) => ({ id, title: `Task ${id}` })));

it('reads many tasks in small batches, looking at each waiting read once', async () => {
  const invoke = owningComputer();
  const wanted = vi.fn(() => true);
  const ids = Array.from({ length: 40 }, (_, index) => `t${index}`);
  const answers = await Promise.all([...ids, ...ids].map((id) => readCompanionTask('many', 'mac', id, invoke as unknown as RemoteInvoke, wanted)));
  expect(answers).toEqual([...ids, ...ids].map((id) => ({ id, title: `Task ${id}` })));
  expect(batches(invoke).map((batch) => batch.length)).toEqual([8, 8, 8, 8, 8]);
  expect(batches(invoke).flat()).toEqual(ids);
  expect(wanted).toHaveBeenCalledTimes(80);
});

it('leaves out reads nobody waits for any more and fills the batch with the others', async () => {
  const invoke = owningComputer();
  const read = (id: string, wanted: boolean) => readCompanionTask('left', 'mac', id, invoke as unknown as RemoteInvoke, () => wanted);
  const left = Array.from({ length: 8 }, (_, index) => read(`left${index}`, false));
  const shared = [read('shared', false), read('shared', true)];
  const kept = Array.from({ length: 7 }, (_, index) => read(`kept${index}`, true));
  expect(await Promise.all(left)).toEqual(left.map(() => null));
  expect(await Promise.all(shared)).toEqual([null, { id: 'shared', title: 'Task shared' }]);
  await Promise.all(kept);
  expect(batches(invoke)).toEqual([['shared', ...kept.map((_, index) => `kept${index}`)]]);
});

const batchOf = (ids: string[]) => ids.map((id) => ({ id, title: `Task ${id}` }));
const heldComputer = () => {
  const held: Array<{ ids: string[]; answer: PromiseWithResolvers<unknown> }> = [];
  const invoke = vi.fn((_device: string, _channel: string, args: unknown[]) => {
    const answer = Promise.withResolvers<unknown>();
    held.push({ ids: (args as [string[]])[0], answer });
    return answer.promise;
  });
  return { held, invoke: invoke as unknown as RemoteInvoke, settled: () => new Promise((resolve) => { setTimeout(resolve, 0); }) };
};

it('asks for two batches at a time and leaves the rest of the connection to the chat', async () => {
  const { held, invoke, settled } = heldComputer();
  const ids = Array.from({ length: 70 }, (_, index) => `t${index}`);
  const reads = ids.map((id) => readCompanionTask('paced', 'mac', id, invoke, () => true, 'topic-list'));
  for (let answered = 0; answered < 9; answered += 1) {
    await settled();
    expect(held.length).toBe(Math.min(answered + 2, 9));
    held[answered]!.answer.resolve(batchOf(held[answered]!.ids));
  }
  expect(await Promise.all(reads)).toEqual(batchOf(ids));
  expect(held.map(({ ids: batch }) => batch.length)).toEqual([8, 8, 8, 8, 8, 8, 8, 8, 6]);
});

it('fails only the topics of the batch that failed', async () => {
  const { held, invoke, settled } = heldComputer();
  const ids = Array.from({ length: 20 }, (_, index) => `t${index}`);
  const reads = Promise.allSettled(ids.map((id) => readCompanionTask('partly', 'mac', id, invoke, () => true, 'topic-list')));
  await settled();
  held[1]!.answer.reject(new Error('[DEVICE_LINK_TIMEOUT] slow'));
  await settled();
  held[0]!.answer.resolve(batchOf(held[0]!.ids));
  held[2]!.answer.resolve(batchOf(held[2]!.ids));
  expect((await reads).map(({ status }) => status === 'fulfilled')).toEqual(ids.map((_, index) => index < 8 || index >= 16));
});

it('keeps two reads of the same topic in order', async () => {
  const { held, invoke, settled } = heldComputer();
  const earlier = readCompanionTask('ordered', 'mac', 'a', invoke, () => true, 'topic-list');
  await settled();
  const later = readCompanionTask('ordered', 'mac', 'a', invoke, () => true, 'topic-list');
  await settled();
  expect(held).toHaveLength(1);
  held[0]!.answer.resolve([{ id: 'a', title: 'Before' }]);
  expect(await earlier).toEqual({ id: 'a', title: 'Before' });
  await settled();
  held[1]!.answer.resolve([{ id: 'a', title: 'After' }]);
  expect(await later).toEqual({ id: 'a', title: 'After' });
});

it('keeps ordinary cards queued while topic reads occupy the connection', async () => {
  const { held, invoke, settled } = heldComputer();
  const ids = Array.from({ length: 10 }, (_, index) => `topic-${index}`);
  const topics = ids.map((id) => readCompanionTask('mixed', 'mac', id, invoke, () => true, 'topic-list'));
  let visible = true;
  const card = readCompanionTask('mixed', 'mac', 'card', invoke, () => visible);
  await settled();
  expect(held.map(({ ids }) => ids)).toEqual([ids.slice(0, 8), ids.slice(8)]);
  held[1]!.answer.resolve(batchOf(held[1]!.ids));
  await settled();
  expect(held).toHaveLength(2);
  visible = false;
  held[0]!.answer.resolve(batchOf(held[0]!.ids));
  expect(await Promise.all(topics)).toEqual(batchOf(ids));
  expect(await card).toBeNull();
  expect(held).toHaveLength(2);
});
