import fs from 'node:fs';
import path from 'node:path';
import { samePersistedIdentity } from '../restartStableIdentityCore.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export function inspectSkillInstallRoot(directory: string) {
  try {
    if (path.isAbsolute(directory)) {
      const root = fs.realpathSync.native(directory);
      const identity = installIdentity(root, true);
      if (identity) return { root, identity };
    }
  } catch {
    throwIpcError('PRECONDITION_FAILED', 'Selected Skill directory could not be verified');
  }
  throwIpcError('PRECONDITION_FAILED', 'Selected Skill directory is unavailable');
}

export function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

export function installIdentity(file: string, directory: boolean): string | null {
  let entry: fs.BigIntStats;
  try { entry = fs.lstatSync(file, { bigint: true }); }
  catch (error) {
    if (missing(error)) return null;
    throwIpcError('PRECONDITION_FAILED', 'Skill path could not be verified');
  }
  try {
    if (fs.realpathSync.native(file) !== file) throw new Error('Non-canonical Skill path');
    if (!(directory ? entry.isDirectory() : entry.isFile())) throw new Error('Unexpected Skill path type');
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!stat.ino || stat.dev !== entry.dev || stat.ino !== entry.ino) throw new Error('Uncertain Skill path identity');
      return [stat.dev, stat.ino, stat.birthtimeNs, ...(directory ? [] : [stat.size, stat.mtimeNs, stat.ctimeNs])].join(':');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    throwIpcError('PRECONDITION_FAILED', 'Skill path could not be verified');
  }
}

export function samePersistedInstallIdentity(
  live: string | null | undefined,
  recorded: string | null | undefined,
): boolean {
  return Boolean(
    live &&
    recorded &&
    samePersistedIdentity(live, recorded, { expectedParts: 3, requirePositiveBirthtimeIndex: 2 }),
  );
}

export function installIdentityDev(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const parts = raw.split(':');
  return parts.length >= 3 && /^(?:0|-?[1-9]\d*)$/.test(parts[0]!) ? parts[0]! : null;
}

export function stageIo(check?: () => void) {
  return {
    mkdir(dir: string) {
      if (!check) return fs.promises.mkdir(dir, { recursive: true });
      check();
      for (let current = dir; ; current = path.dirname(current)) {
        if (installIdentity(current, true)) break;
      }
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    },
    write(file: string, bytes: string | Uint8Array, executable = false) {
      if (!check) return fs.promises.writeFile(file, bytes);
      check();
      if (!installIdentity(path.dirname(file), true)) throw new Error('Skill staging parent disappeared');
      const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
      try {
        if (executable) fs.fchmodSync(fd, 0o700);
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
    },
    rename(from: string, to: string) {
      if (!check) return fs.promises.rename(from, to);
      check();
      if (!installIdentity(from, false) || installIdentity(to, false)) throw new Error('Skill staging entry changed');
      fs.renameSync(from, to);
    },
  };
}
