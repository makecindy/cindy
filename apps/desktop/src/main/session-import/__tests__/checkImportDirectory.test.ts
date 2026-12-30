import { fork, type Serializable } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, expect, it, vi } from 'vitest';
import { checkImportDirectory, withImportDirectoryCheck } from '../checkImportDirectory';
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

it('retries a helper that never started without waiting the full start limit again', async () => {
  vi.useFakeTimers();
  const probes = installFakeProbes((probe, directory) => {
    if (directory !== 'recovered') return;
    probe.start();
    probe.confirm(true);
  });
  const result = withImportDirectoryCheck(new AbortController().signal, async check =>
    [await check('one'), await check('two'), await check('recovered')]);
  await vi.advanceTimersByTimeAsync(22_000);
  expect(await result).toEqual([null, null, true]);
  expect(probes.map(probe => probe.kill.mock.calls.length)).toEqual([1, 1, 1]);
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
