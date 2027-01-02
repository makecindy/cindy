import { expect, it } from 'vitest';
import { __testing, remoteMediaTurn, type RemoteMediaPurpose } from '../remoteMediaTurns';

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function board(device: string) {
  const started: string[] = [];
  const finish = new Map<string, (error?: Error) => void>();
  const add = (name: string, purpose: RemoteMediaPurpose) => {
    const turn = remoteMediaTurn('owner', device, purpose);
    const done = turn.run(() => new Promise<void>((resolve, reject) => {
      started.push(name);
      finish.set(name, (error) => error ? reject(error) : resolve());
    }));
    return { turn, done };
  };
  const end = async (name: string, error?: Error) => { finish.get(name)!(error); await settle(); };
  return { started, add, end };
}

it('lets every waiting read through even when newer and more urgent ones keep arriving', async () => {
  const { started, add, end } = board('fair');
  for (const name of ['a', 'b', 'c']) void add(name, 'display').done;
  void add('old check', 'revalidate').done;
  void add('old thumbnail', 'display').done;
  await settle();
  const running = [...started];
  for (let round = 0; round < 8; round++) {
    void add(`opened ${round}`, 'requested').done;
    await settle();
    await end(`opened ${round}`);
    void add(`newer ${round}`, 'display').done;
    await end(running.shift()!);
    running.push(started.at(-1)!);
  }
  expect(started).toContain('old check');
  expect(started).toContain('old thumbnail');
  for (let index = 0; index < started.length; index++) await end(started[index]!);
  expect(started).toHaveLength(21);
  expect(__testing.laneCount()).toBe(0);
});

it('runs opened reads first, then the newest thumbnail, and brings a repeated one forward', async () => {
  const { started, add, end } = board('order');
  for (const name of ['a', 'b', 'c', 'first', 'second', 'third']) {
    const { turn } = add(name, 'display');
    if (name === 'first') queueMicrotask(() => setImmediate(() => turn.want('display')));
  }
  await settle();
  await settle();
  await end('a');
  expect(started.slice(3)).toEqual(['first']);
  void add('opened', 'requested').done;
  await settle();
  expect(started.at(-1)).toBe('opened');
  await end('b');
  expect(started.at(-1)).toBe('third');
  for (let index = 0; index < started.length; index++) await end(started[index]!);
  expect(__testing.laneCount()).toBe(0);
});

it('frees the place of a failed read', async () => {
  const { started, add, end } = board('failing');
  const failed = expect(add('a', 'display').done).rejects.toThrow('offline');
  for (const name of ['b', 'c', 'next']) void add(name, 'display').done;
  await settle();
  expect(started).toEqual(['a', 'b', 'c']);
  await end('a', new Error('offline'));
  await failed;
  expect(started.at(-1)).toBe('next');
  for (const name of ['b', 'c', 'next']) await end(name);
  expect(__testing.laneCount()).toBe(0);
});

it('withdraws a read that stops waiting, so it never holds a place', async () => {
  const { started, add, end } = board('withdrawn');
  for (const name of ['a', 'b', 'c']) void add(name, 'display').done;
  const waiting = add('gone', 'display');
  void add('next', 'display').done;
  waiting.turn.leave();
  await expect(waiting.done).rejects.toThrow('FILE_PEER_CANCELLED');
  await end('a');
  expect(started).toEqual(['a', 'b', 'c', 'next']);
  for (const name of ['b', 'c', 'next']) await end(name);
  expect(__testing.laneCount()).toBe(0);
});
