import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  version: '2.108.0',
  spawn: vi.fn<(binary: string, args: string[]) => unknown>(),
}));
vi.mock('node:child_process', () => ({
  execFile: (_binary: string, _args: string[], _options: unknown, done: (error: Error | null, stdout: string) => void) =>
    done(null, `gh version ${mocks.version} (2026-12-16)\n`),
  spawn: mocks.spawn,
}));

import { GH_VERSION, PREVIOUS_GH_VERSION, ghArtifact } from '../git-context/ghArtifact';
import { configureManagedGhRoot, managedGhNeedsUpgrade, resolveGhBinary } from '../git-context/ghBinary';
import { isGhUpToDate, loginWithGh } from '../git-context/githubSetup';
import { toolInstallKey, toolInstallRecordPath } from '../managed-tools/installed';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'gh-upgrade-'));
  configureManagedGhRoot(root);
  mocks.spawn.mockReset().mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() });
    queueMicrotask(() => child.emit('close', 0));
    return child;
  });
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function install(version: typeof GH_VERSION | typeof PREVIOUS_GH_VERSION): Promise<string> {
  const artifact = ghArtifact(process.platform, process.arch, version)!;
  const generation = '00000000-0000-4000-8000-000000000000';
  const executable = path.join(root, 'tools', toolInstallKey(artifact), generation, ...artifact.executable.split('/'));
  await mkdir(path.dirname(executable), { recursive: true });
  await writeFile(executable, '');
  await writeFile(toolInstallRecordPath(root, artifact), JSON.stringify({ sha256: artifact.sha256, generation }));
  return executable;
}

it('keeps using an already installed older gh until the current one is installed', async () => {
  expect(await managedGhNeedsUpgrade()).toBe(false);
  const previous = await install(PREVIOUS_GH_VERSION);
  expect(await managedGhNeedsUpgrade()).toBe(true);
  expect(await resolveGhBinary()).toBe(previous);
  const current = await install(GH_VERSION);
  expect(await resolveGhBinary()).toBe(current);
  expect(await managedGhNeedsUpgrade()).toBe(false);
});

it.each([
  ['2.101.0', false], ['2.107.9', false], ['2.108.0', true], ['2.110.1', true], ['3.0.0', true], ['DEV', false],
])('treats gh %s as up to date: %s', async (version, expected) => {
  mocks.version = version;
  expect(await isGhUpToDate('gh')).toBe(expected);
});

it.each([
  { version: '2.108.0', mode: 'login', permanent: true },
  { version: '2.101.0', mode: 'login', permanent: false },
  { version: '2.108.0', mode: 'refresh', permanent: false },
] as const)('asks gh $version for a non-expiring $mode only where the flag exists', async ({ version, mode, permanent }) => {
  mocks.version = version;
  await loginWithGh('gh', new AbortController().signal, () => undefined, { mode });
  const args = mocks.spawn.mock.calls[0]![1];
  expect(args.slice(0, 2)).toEqual(['auth', mode]);
  expect(args.includes('--no-expiring')).toBe(permanent);
});
