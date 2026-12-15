import fs from 'node:fs';
import path from 'node:path';

import { isPathInsideDir } from './dirDeposit.js';

export type LocalPathClassification =
  | { kind: 'not-local' }
  | { kind: 'unsupported-type'; ext: string; name: string }
  | { kind: 'inside-workdir'; absPath: string; mimeType: string; size: number; name: string }
  | { kind: 'outside-workdir'; absPath: string; mimeType: string; size: number; name: string };

export interface LocalPathGrantDeps {
  mimeForExt(ext: string): string | null;
}

export function classifyLocalAttachmentPath(
  input: string,
  workdirAbs: string | null,
  deps: LocalPathGrantDeps,
): LocalPathClassification {
  if (typeof input !== 'string' || input.includes('\0') || !path.isAbsolute(input)) {
    return { kind: 'not-local' };
  }
  let realFile: string;
  try {
    realFile = fs.realpathSync.native(input);
  } catch {
    return { kind: 'not-local' };
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(realFile);
  } catch {
    return { kind: 'not-local' };
  }
  if (!stat.isFile()) return { kind: 'not-local' };

  const name = path.basename(realFile);
  const ext = path.extname(realFile).toLowerCase();
  const mimeType = deps.mimeForExt(ext);
  if (!mimeType) return { kind: 'unsupported-type', ext, name };

  let inside = false;
  if (workdirAbs) {
    try {
      const realWorkdir = fs.realpathSync.native(workdirAbs);
      inside = isPathInsideDir(realWorkdir, realFile);
    } catch {
      inside = false;
    }
  }
  const base = { absPath: realFile, mimeType, size: stat.size, name };
  return inside ? { kind: 'inside-workdir', ...base } : { kind: 'outside-workdir', ...base };
}
