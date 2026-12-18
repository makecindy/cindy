import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import path from 'node:path';

export function ensureDevPosixResidentOwner(layout) {
  if (layout.packaged || process.platform === 'win32') return;
  const executable = layout.posixResidentOwner;
  if (!executable || !path.isAbsolute(executable)) throw new Error('POSIX resident owner path must be absolute');
  const directory = path.dirname(path.dirname(path.dirname(executable)));
  const build = path.join(directory, 'build.mjs');
  const inputs = [build, path.join(directory, 'build-target.mjs'), path.join(directory, 'main.c')];
  if (!inputs.every(input => existsSync(input))) return;
  const newest = Math.max(...inputs.map(input => statSync(input).mtimeMs));
  try {
    accessSync(executable, constants.X_OK);
    if (statSync(executable).mtimeMs >= newest) return;
  } catch (error) {
    if (!['ENOENT', 'EACCES'].includes(error.code)) throw error;
  }
  execFileSync(process.execPath, [build, executable], { stdio: 'inherit' });
}
