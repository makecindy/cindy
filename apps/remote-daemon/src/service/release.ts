import fs from 'node:fs/promises';
import path from 'node:path';
import { isSafeVersionString } from '../paths.js';

export interface DaemonRelease {
  version: string;
  sourceDir: string;
  sha256: string;
}

export async function readDaemonRelease(
  sourceDir: string,
  manifestFile: string,
  target: { platform: string; arch: string },
): Promise<DaemonRelease> {
  const [metadataRaw, manifestRaw] = await Promise.all([
    fs.readFile(path.join(sourceDir, 'version.json'), 'utf8'),
    fs.readFile(manifestFile, 'utf8'),
  ]);
  const metadata = JSON.parse(metadataRaw);
  const manifest = JSON.parse(manifestRaw);
  const version: unknown = metadata?.version;
  if (typeof version !== 'string' || !isSafeVersionString(version) || manifest?.version !== version) {
    throw new Error('REMOTE_DAEMON_RELEASE_VERSION_MISMATCH');
  }
  if (
    metadata.platform !== target.platform || metadata.arch !== target.arch ||
    manifest.platform !== target.platform || manifest.arch !== target.arch
  ) {
    throw new Error('REMOTE_DAEMON_RELEASE_TARGET_MISMATCH');
  }
  const sha256: unknown = manifest.sha256;
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(sha256)) {
    throw new Error('REMOTE_DAEMON_RELEASE_DIGEST_MISSING');
  }

  const helpers = target.platform === 'darwin'
    ? ['cindy-remote-media', 'cindy-macos-h264-capture', 'cindy-macos-desktop-input', 'cindy-recovery-key', 'cindy-remote-desktop-menu', 'cindy-viewer-display']
    : target.platform === 'win32'
      ? ['cindy-remote-media.exe', 'cindy-windows-desktop-input.exe', 'cindy-remote-launcher.exe']
      : target.platform === 'linux'
        ? ['cindy-remote-media', 'cindy-linux-desktop-capture']
        : null;
  if (!helpers) throw new Error('REMOTE_DAEMON_RELEASE_PLATFORM_UNSUPPORTED');
  const runtime = target.platform === 'win32' ? 'node.exe' : 'node';
  const requiredFiles = ['daemon.mjs', 'core.wasm', path.join('native', runtime), ...helpers.map((name) => path.join('native', name))];
  if (target.platform === 'darwin') {
    const contents = 'CindyRemoteDaemon.app/Contents';
    requiredFiles.push(contents + '/MacOS/CindyRemoteDaemon', contents + '/Resources/core.wasm',
      ...helpers.map(name => contents + '/Resources/tools/remote-desktop/' + name));
  }
  for (const file of requiredFiles) {
    const stat = await fs.lstat(path.join(sourceDir, file));
    if (!stat.isFile() || stat.size === 0) {
      throw new Error('REMOTE_DAEMON_RELEASE_FILE_INVALID: ' + file);
    }
  }
  return { version, sourceDir, sha256: sha256.toLowerCase() };
}
