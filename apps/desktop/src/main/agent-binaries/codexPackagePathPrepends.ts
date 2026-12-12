import fs from 'node:fs';
import path from 'node:path';

export function codexPackagePathPrepends(binaryPath: string | undefined, platform: NodeJS.Platform): string[] {
  if (platform !== 'win32' || !binaryPath) return [];
  const paths = path.win32;
  const binDir = paths.dirname(binaryPath);
  if (paths.basename(binaryPath) !== 'codex.exe' || paths.basename(binDir) !== 'bin') return [];
  return fs.existsSync(paths.join(paths.dirname(binDir), 'codex-package.json')) ? [binDir] : [];
}
