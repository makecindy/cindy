import fs from 'node:fs/promises';
import path from 'node:path';
import { readDaemonRelease } from '../remote-daemon/src/service/release.js';
import { computeDirectorySha256 } from '../remote-daemon/src/upgrade/versionedStore.js';

export async function stageRemoteDaemonExtraResource(
  inputPath: string,
  resourceRoot: string,
  target: { platform: string; arch: string },
): Promise<void> {
  const sourceDir = path.resolve(inputPath);
  if (!(await fs.lstat(sourceDir)).isDirectory()) throw new Error('REMOTE_DAEMON_RELEASE_DIRECTORY_INVALID');
  const sourceManifest = path.join(path.dirname(sourceDir), path.basename(sourceDir) + '.manifest.json');
  await fs.mkdir(resourceRoot);
  const stagedManifest = path.join(resourceRoot, 'release-manifest.json');
  const stagedDir = path.join(resourceRoot, 'release');
  await fs.copyFile(sourceManifest, stagedManifest);
  const release = await readDaemonRelease(sourceDir, stagedManifest, target);
  if (release.version !== path.basename(sourceDir)) throw new Error('REMOTE_DAEMON_RELEASE_DIRECTORY_MISMATCH');
  await fs.cp(sourceDir, stagedDir, { recursive: true });
  const staged = await readDaemonRelease(stagedDir, stagedManifest, target);
  if (await computeDirectorySha256(stagedDir) !== staged.sha256) {
    throw new Error('REMOTE_DAEMON_RELEASE_DIGEST_MISMATCH');
  }
}

export async function refreshWindowsDaemonDigest(buildPath: string): Promise<void> {
  const root = path.join(buildPath, 'resources', 'remote-daemon');
  const file = path.join(root, 'release-manifest.json');
  const manifest = JSON.parse(await fs.readFile(file, 'utf8'));
  manifest.sha256 = await computeDirectorySha256(path.join(root, 'release'));
  await fs.writeFile(file, JSON.stringify(manifest, null, 2) + '\n');
}
