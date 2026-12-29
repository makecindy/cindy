import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, cp, lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { checksums, releaseIdentity, writeChecksums } from '../../apps/host/scripts/host-package-release.ts';
import { digest } from '../windows-qualification/package-checks.ts';

export type Release = { commit: string; runId: string; version: string; region: 'global' | 'cn'; arch: 'arm64' | 'x64' };
export type Input = { release: Release; out: string };
export type Build = Input & { root: string; inventorySha256: string };
export type Artifact = { file: string; sha256: string };
export type Runner = (command: string, args: string[]) => string;
export const execute: Runner = (command, args) => {
  const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true, timeout: 600_000, maxBuffer: 16 << 20 });
  assert(!result.error && result.status === 0, 'Command failed: ' + path.basename(command));
  return result.stdout + result.stderr;
};

export async function output(config: Input) {
  const { commit, runId, region, arch, version } = config.release;
  assert(typeof commit === 'string' && typeof runId === 'string' && typeof version === 'string');
  assert(['global', 'cn'].includes(region) && ['arm64', 'x64'].includes(arch));
  assert.deepEqual(releaseIdentity({ CINDY_HOST_COMMIT: commit, CINDY_HOST_RUN_ID: runId }, version), { commit, runId, version });
  assert(path.isAbsolute(config.out));
  await mkdir(config.out);
  return realpath(config.out);
}

export async function pin(file: string, expected: string) {
  assert((await lstat(file)).isFile() && /^[0-9a-f]{64}$/.test(expected));
  assert.equal(await digest(file), expected, 'Artifact SHA-256 mismatch');
}

export async function stage(artifact: Artifact, target: string) {
  await pin(artifact.file, artifact.sha256);
  await copyFile(artifact.file, target);
  await pin(target, artifact.sha256);
}

export async function publish(out: string, name: string, value: unknown) {
  const file = path.join(out, name);
  if (value !== null) await writeFile(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  const hash = await digest(file);
  await writeFile(file + '.sha256', hash + '  ' + name + '\n', { flag: 'wx' });
  return hash;
}

export async function verified(root: string, expected: Release, platform: 'darwin' | 'win32') {
  const sums = await checksums(root, platform === 'darwin');
  assert.deepEqual(sums, JSON.parse(await readFile(path.join(root, 'SHA256SUMS.json'), 'utf8')), 'Host inventory mismatch');
  const metadata = JSON.parse(await readFile(path.join(root, 'release.json'), 'utf8'));
  assert.equal(metadata.platform, platform);
  assert.equal(metadata.environment, undefined);
  for (const key of ['commit', 'runId', 'region', 'version', 'arch'] as const) assert.equal(metadata[key], expected[key], key);
  const win = platform === 'win32';
  const launcher = win ? 'cindy-host.cmd' : 'cindy-host';
  assert(sums[launcher] && sums['bin/host.mjs'] && sums[win ? 'bin/node.exe' : 'bin/node']);
  const electron: string = metadata.electronBinary.replaceAll('\\', '/');
  assert(electron.startsWith('resources/credential-runtime/') && sums[electron], 'Missing credential runtime');
  return { sums, electron };
}

export async function prepare(config: Build, platform: 'darwin' | 'win32') {
  const out = await output(config), root = path.join(out, 'host');
  assert(!out.startsWith(await realpath(config.root) + path.sep));
  await cp(config.root, root, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
  await pin(path.join(root, 'SHA256SUMS.json'), config.inventorySha256);
  const { sums, electron } = await verified(root, config.release, platform);
  async function finish(signed: Set<string>) {
    const after = await writeChecksums(root, platform === 'darwin');
    for (const name of new Set([...Object.keys(sums), ...Object.keys(after)])) {
      if (signed.has(name)) assert(after[name] && sums[name]);
      else if (platform !== 'darwin' || !name.endsWith('/_CodeSignature/CodeResources'))
        assert.equal(after[name], sums[name], 'Unexpected signing change: ' + name);
    }
    await verified(root, config.release, platform);
  }
  return { out, root, electron, finish };
}
