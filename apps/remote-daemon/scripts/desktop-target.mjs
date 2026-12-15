import { execFileSync } from 'node:child_process';
import path from 'node:path';

export function desktopDaemonTarget(root, platform, arch, bundleId) {
  const base = path.join(root, 'dist', 'release');
  if (platform !== 'darwin') {
    if (arch !== process.arch) throw new Error('Cross builds require a matching CINDY_REMOTE_DAEMON_RELEASE_DIR');
    return { releaseBase: base, args: [] };
  }
  if (!['arm64', 'x64'].includes(arch)) throw new Error('Invalid Darwin target');
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(bundleId)) throw new Error('Invalid Darwin bundle ID');
  return {
    releaseBase: path.join(base, `darwin-${arch}`, bundleId),
    args: [`--desktop-arch=${arch}`],
  };
}

/** @param {(file: string, args: string[], options: { encoding: 'utf8', timeout: number }) => string} [run] */
export function macDaemonNode(arch, env = process.env, run = execFileSync) {
  if (arch === process.arch) return process.execPath;
  const key = `CINDY_REMOTE_DAEMON_${arch.toUpperCase()}_NODE`;
  const binary = env[key]?.trim();
  if (!binary || !path.isAbsolute(binary)) throw new Error(`Set ${key} to an absolute Node path for darwin-${arch}`);
  const actual = run(binary, ['-p', 'process.platform + ":" + process.arch + ":" + process.version'], {
    encoding: 'utf8', timeout: 15000,
  }).trim();
  if (actual !== `darwin:${arch}:${process.version}`) throw new Error(`Wrong ${key} runtime: ${actual}`);
  return binary;
}
