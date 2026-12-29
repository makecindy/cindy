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
