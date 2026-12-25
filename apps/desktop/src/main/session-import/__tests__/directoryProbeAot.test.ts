import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { spawnAotHelperProcess, type AotHelperChild } from '../../aot-helpers/aotHelperProcess';
import { spawnTypeScriptHelper } from '../../../test/aotHelperChild';
import { withDirectoryProbe } from '../directoryProbe';
import { installImportRuntime } from '../sessionImportOwnership';

function awaitFinal(child: AotHelperChild): Promise<{ partials: unknown[]; final: unknown }> {
  return new Promise(resolve => {
    const partials: unknown[] = [];
    const receive = (value: unknown) => {
      if (value && typeof value === 'object' && 'partial' in value) {
        partials.push(value);
        return;
      }
      child.removeListener('message', receive);
      resolve({ partials, final: value });
    };
    child.on('message', receive);
  });
}

function encodeAbsolutePath(target: string): string {
  if (process.platform === 'win32') return `${target[0]}-${target.slice(3).split('\\').join('-')}`;
  return target.slice(1).split('/').join('-');
}

it('streams partial and final directory responses over stdio JSONL', async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cindy-aot-probe-')));
  const linked = path.join(dir, 'linked');
  const ordinary = path.join(dir, 'ordinary');
  await mkdir(path.join(linked, 'nested', '中文'), { recursive: true });
  await mkdir(path.join(ordinary, '.git'), { recursive: true });
  await writeFile(path.join(linked, '.git'), 'gitdir: ../ordinary/.git/worktrees/linked\n');
  const probe = spawnTypeScriptHelper('src/main/session-import/importDirectoryProcess.ts');
  try {
    const response = awaitFinal(probe);
    probe.postMessage(path.join(linked, 'nested', '中文'));
    expect(await response).toEqual({
      partials: [{ partial: { exists: true, worktreeRoot: null } }],
      final: { exists: true, worktreeRoot: ordinary.replace(/\\/g, '/') },
    });
    const encoded = awaitFinal(probe);
    probe.postMessage({ encodedProject: encodeAbsolutePath(path.join(dir, 'linked')) });
    expect(await encoded).toEqual({ partials: [], final: path.join(dir, 'linked').replace(/\\/g, '/') });
  } finally {
    probe.kill();
    await probe.closed;
    await rm(dir, { recursive: true, force: true });
  }
});

it('responds to encoded project lookups and exits cleanly on kill', async () => {
  const probe = spawnTypeScriptHelper('src/main/session-import/importDirectoryProcess.ts');
  const exited = new Promise<void>(resolve => probe.once('exit', () => resolve()));
  const response = awaitFinal(probe);
  probe.postMessage({ encodedProject: 'definitely-missing-cindy-aot-path' });
  expect(await response).toEqual({ partials: [], final: null });
  probe.kill();
  await exited;
  await probe.closed;
});

it('works with withDirectoryProbe and closes the helper after the run', async () => {
  let started = 0;
  installImportRuntime({
    startProbe: () => {
      started += 1;
      return spawnTypeScriptHelper('src/main/session-import/importDirectoryProcess.ts');
    },
  } as never);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-aot-runtime-'));
  try {
    const result = await withDirectoryProbe(async probe => [
      await probe(dir),
      await probe({ encodedProject: 'definitely-missing-cindy-aot-path' }),
    ]);
    expect(result).toEqual([{ exists: true, worktreeRoot: null }, null]);
    expect(started).toBe(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('falls back synchronously when the AOT binary cannot be spawned', async () => {
  const fallback: AotHelperChild = {
    on: () => fallback,
    once: () => fallback,
    removeListener: () => fallback,
    postMessage: () => {},
    kill: () => true,
    closed: Promise.resolve(),
  };
  expect(spawnAotHelperProcess({
    binary: path.join(os.tmpdir(), 'missing-cindy-aot-binary'),
    fallback: () => fallback,
  })).toBe(fallback);
  await new Promise(resolve => setImmediate(resolve));
});
