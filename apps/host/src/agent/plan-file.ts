import fs from 'node:fs';
import path from 'node:path';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { renameSyncWithRetry, stageExclusiveFileSync } from '../../../desktop/src/main/utils/atomicWriteFile.js';

export interface PlanEdit {
  sessionId: string;
  requestId: string;
  planFilePath: string;
  content: string;
}

export interface PlanAuthority {
  pending(sessionId: string): readonly { request: { kind?: string; requestId?: string; planFilePath?: string } }[];
  roots(sessionId: string): Promise<readonly string[]>;
}

function physicalParent(file: string): string {
  try { return fs.realpathSync(path.dirname(file)); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throwIpcError('NOT_FOUND', 'Plan directory no longer exists');
    throw error;
  }
}

export async function writePendingPlan(edit: PlanEdit, authority: PlanAuthority, check: () => void) {
  const file = edit.planFilePath;
  const denied = { success: false, error: 'Plan file unavailable for this review' };
  const windows = process.platform === 'win32';
  const components = windows ? file.split(/[\\/]/) : file.split('/');
  if (!path.isAbsolute(file) || file.includes('\0') || components.includes('..')
    || (windows && file.slice(path.parse(file).root.length).includes(':'))
    || path.extname(file).toLowerCase() !== '.md') return denied;
  const pending = () => authority.pending(edit.sessionId).some(({ request }) =>
    request.kind === 'plan_review' && request.requestId === edit.requestId && request.planFilePath === file);
  if (!pending()) return denied;
  const roots = await authority.roots(edit.sessionId);
  check();
  if (!pending()) return denied;
  const parent = physicalParent(file);
  const target = path.join(parent, path.basename(file));
  const allowed = roots.some(root => {
    let real: string;
    try { real = fs.realpathSync(root); } catch { return false; }
    const rel = path.relative(real, target);
    return rel.length > 0 && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
  });
  if (!allowed) return denied;
  const directory = fs.lstatSync(parent, { bigint: true });
  if (!directory.isDirectory()) return denied;
  const before = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (before && (!before.isFile() || before.nlink !== 1n)) return denied;
  const temporary = stageExclusiveFileSync(target, edit.content, before ? Number(before.mode & 0o777n) : 0o600);
  let published = false;
  try {
    const currentDirectory = fs.lstatSync(parent, { bigint: true });
    if (directory.dev !== currentDirectory.dev || directory.ino !== currentDirectory.ino || !currentDirectory.isDirectory()) return denied;
    const now = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (now?.ino !== before?.ino || now?.dev !== before?.dev || now?.ctimeNs !== before?.ctimeNs
      || physicalParent(file) !== parent) return denied;
    check();
    if (!pending()) return denied;
    renameSyncWithRetry(temporary, target);
    published = true;
    return { success: true };
  } finally {
    if (!published) fs.rmSync(temporary, { force: true });
  }
}
