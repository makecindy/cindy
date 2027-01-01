import { fork, type Serializable } from 'node:child_process';
import { EventEmitter, getEventListeners, once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, expect, it, vi } from 'vitest';
const warn = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', async original => ({
  ...await original<typeof import('../../logger.js')>(),
  createLogger: () => ({ debug() {}, info() {}, warn, error() {} }),
}));

import { checkImportDirectory, withImportDirectoryCheck } from '../checkImportDirectory';
import { scanDeadline, withDirectoryProbe } from '../directoryProbe';
import { installImportRuntime, type DirectoryPorts } from '../sessionImportOwnership';

type Probe = ReturnType<DirectoryPorts['startProbe']>;

function installProbe(startProbe: () => Probe) {
  installImportRuntime({ startProbe } as unknown as Parameters<typeof installImportRuntime>[0]);
}

function forkProbe(): Probe {
  const child = fork(fileURLToPath(new URL('../importDirectoryProcess.ts', import.meta.url)), [], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    execArgv: ['--import', 'tsx'],
    env: { ...process.env, CINDY_SESSION_IMPORT_PROBE: '1' },
  });
  return Object.assign(child, { postMessage: (data: Serializable) => { child.send(data); } });
}

class FakeProbe extends EventEmitter {
  kill = vi.fn(() => true);
  constructor(private readonly answer: (probe: FakeProbe, directory: string) => void) { super(); }
  postMessage(request: string | { encodedProject: string } | { directory: string }) {
    if (typeof request === 'object' && 'directory' in request) this.answer(this, request.directory);
  }
  start() { this.emit('message', { started: true }); }
  confirm(exists: boolean) { this.emit('message', { exists, worktreeRoot: null }); }
}

function installFakeProbes(answer: (probe: FakeProbe, directory: string) => void) {
  const probes: FakeProbe[] = [];
  installProbe(() => {
    const probe = new FakeProbe(answer);
    probes.push(probe);
    return probe;
  });
  return probes;
}

afterEach(() => { vi.useRealTimers(); });

it('checks literal directory names, regular files and missing paths with the real helper process', { timeout: 30_000 }, async () => {
  installProbe(forkProbe);
  const root = await mkdtemp(path.join(os.tmpdir(), 'cindy-import-'));
  const dir = path.join(root, "a [1] & 'quoted'");
  const file = path.join(root, 'note');
  try {
    await mkdir(dir);
    await writeFile(file, 'fixture');
    const answers = await withImportDirectoryCheck(new AbortController().signal, async check => [
      await check(dir), await check(file), await check(path.join(dir, 'gone')), await check('nul\0byte'),
    ]);
    expect(answers).toEqual([true, false, false, null]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('settles an in-flight check on abort and skips checks that already have an aborted signal', async () => {
  const probes = installFakeProbes(() => undefined);
  const controller = new AbortController();
  const pending = checkImportDirectory('Z:\\offline', controller.signal);
  controller.abort();
  expect(await pending).toBeNull();
  expect(probes[0]!.kill).toHaveBeenCalled();
  expect(await checkImportDirectory('Z:\\offline', controller.signal)).toBeNull();
  expect(probes).toHaveLength(1);
});

it('stops a helper cancelled before its process has launched', async () => {
  const probes = installFakeProbes(() => undefined);
  const controller = new AbortController();
  const pending = checkImportDirectory('project', controller.signal);
  probes[0]!.kill.mockReturnValueOnce(false);
  controller.abort();
  expect(await pending).toBeNull();
  probes[0]!.emit('spawn');
  expect(probes[0]!.kill).toHaveBeenCalledTimes(2);
});

it('does not report an existing folder as unconfirmed only because the helper started slowly', async () => {
  vi.useFakeTimers();
  installFakeProbes(probe => setTimeout(() => {
    probe.start();
    probe.confirm(true);
  }, 6000));
  const result = checkImportDirectory('C:\\work\\project', new AbortController().signal);
  await vi.advanceTimersByTimeAsync(6001);
  expect(await result).toBe(true);
});

it('leaves a hung directory unconfirmed after five seconds and still checks the next one', async () => {
  vi.useFakeTimers();
  const probes = installFakeProbes((probe, directory) => {
    probe.start();
    if (directory === 'online') probe.confirm(true);
  });
  const settled = vi.fn();
  const result = withImportDirectoryCheck(new AbortController().signal, async check => {
    const offline = await check('offline');
    settled(offline);
    return [offline, await check('online')];
  });
  await vi.advanceTimersByTimeAsync(4999);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).toEqual([null, true]);
  expect(probes.map(probe => probe.kill.mock.calls.length)).toEqual([1, 1]);
});

it('adds at most one fixed allowance for slow helpers to a run of hung directories', async () => {
  vi.useFakeTimers();
  installFakeProbes(probe => setTimeout(() => probe.start(), 6000));
  const startedAt = Date.now();
  const result = withImportDirectoryCheck(new AbortController().signal, async check => {
    const answers = [];
    for (let index = 0; index < 20; index++) answers.push(await check('hung-' + index));
    return { answers, ms: Date.now() - startedAt };
  });
  await vi.runAllTimersAsync();
  const { answers, ms } = await result;
  expect(answers).toEqual(Array(20).fill(null));
  expect(ms).toBeLessThanOrEqual(20 * 5000 + 20_000);
});

it('keeps the normal five seconds after a helper launch overran the whole allowance', async () => {
  vi.useFakeTimers();
  installFakeProbes((probe, directory) => {
    if (directory === 'blocked') return void vi.advanceTimersByTime(31_000);
    setTimeout(() => { probe.start(); probe.confirm(true); }, 4900);
  });
  const result = withImportDirectoryCheck(new AbortController().signal, async check => [await check('blocked'), await check('healthy')]);
  await vi.runAllTimersAsync();
  expect(await result).toEqual([null, true]);
});

it('still confirms a folder behind a slow helper after hung directories and after a long idle exit', async () => {
  vi.useFakeTimers();
  const probes = installFakeProbes((probe, directory) => {
    setTimeout(() => {
      probe.start();
      if (directory === 'healthy') probe.confirm(true);
    }, 6000);
  });
  const result = withImportDirectoryCheck(new AbortController().signal, async check => {
    const answers = [await check('hung-1'), await check('hung-2'), await check('healthy')];
    await new Promise(resolve => setTimeout(resolve, 60_000));
    probes.at(-1)!.emit('exit', 1);
    return [...answers, await check('healthy')];
  });
  await vi.runAllTimersAsync();
  expect(await result).toEqual([null, null, true, true]);
});

it('stops an idle helper as soon as the import is cancelled and detaches its listener', async () => {
  const probes = installFakeProbes(probe => {
    probe.start();
    probe.confirm(true);
  });
  const controller = new AbortController();
  const finish = Promise.withResolvers<void>();
  const checked = Promise.withResolvers<void>();
  const result = withImportDirectoryCheck(controller.signal, async check => {
    await check('one');
    checked.resolve();
    await finish.promise;
    return check('two');
  });
  await checked.promise;
  expect(probes[0]!.kill).not.toHaveBeenCalled();
  controller.abort();
  expect(probes[0]!.kill).toHaveBeenCalledTimes(1);
  finish.resolve();
  expect(await result).toBeNull();
  expect(probes).toHaveLength(1);
  expect(probes[0]!.kill).toHaveBeenCalledTimes(1);
  const completed = new AbortController();
  await checkImportDirectory('one', completed.signal);
  expect(getEventListeners(completed.signal, 'abort')).toHaveLength(0);
});

it('ends the real helper process when cancelled between two checks', { timeout: 30_000 }, async () => {
  const children: ReturnType<typeof fork>[] = [];
  installProbe(() => {
    const child = forkProbe();
    children.push(child as unknown as ReturnType<typeof fork>);
    return child;
  });
  const controller = new AbortController();
  await withImportDirectoryCheck(controller.signal, async check => {
    expect(await check(os.tmpdir())).toBe(true);
    const exited = once(children[0]!, 'exit');
    controller.abort();
    await exited;
  });
  expect(children).toHaveLength(1);
});

it('logs helper failures once per stage without paths and stays quiet for cancellation and hung directories', async () => {
  vi.useFakeTimers();
  vi.advanceTimersByTime(3_600_000);
  warn.mockClear();
  installFakeProbes((probe, directory) => {
    if (directory === 'crash') probe.emit('exit', 7);
    if (directory === 'broken') probe.emit('error', Object.assign(new Error('/private/path'), { code: 'EACCES' }));
    if (directory === 'send') throw Object.assign(new Error('/private/path'), { code: '/private/path' });
    if (directory === 'hung') probe.start();
  });
  const result = withDirectoryProbe<{ directory: string }, void>(async probe => {
    for (const directory of ['crash', 'crash', 'broken', 'send', 'hung', 'silent', 'after']) await probe({ directory }, scanDeadline());
  });
  await vi.runAllTimersAsync();
  await result;
  const controller = new AbortController();
  const cancelled = checkImportDirectory('silent', controller.signal);
  controller.abort();
  await cancelled;
  expect(warn.mock.calls).toEqual([
    ['session import directory probe failed', { stage: 'exit', code: 7 }],
    ['session import directory probe failed', { stage: 'error', code: 'EACCES' }],
    ['session import directory probe failed', { stage: 'send', code: 'UNKNOWN' }],
    ['session import directory probe failed', { stage: 'start-timeout', code: 'UNKNOWN' }],
  ]);
});

it.each(['exit', 'error'])('replaces a helper after an idle %s between two checks', async event => {
  const probes = installFakeProbes(probe => {
    probe.start();
    probe.confirm(true);
  });
  const answers = await withImportDirectoryCheck(new AbortController().signal, async check => {
    const first = await check('one');
    probes[0]!.emit(event, new Error('helper failed'));
    return [first, await check('two')];
  });
  expect(answers).toEqual([true, true]);
  expect(probes).toHaveLength(2);
});
