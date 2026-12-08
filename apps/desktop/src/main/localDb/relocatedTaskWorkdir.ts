import { lstat, realpath } from 'node:fs/promises';
import { workingDirEquals } from '../../shared/workingDir.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { DbClient } from './client/DbClient.js';
import { getDbClient } from './client/current.js';

export const storedTaskWorkdir = Symbol('storedTaskWorkdir');

export async function verifyRelocatedTaskWorkdir(
  sessionId: string,
  requestedDir: string | null | undefined | typeof storedTaskWorkdir,
  client: DbClient = getDbClient(),
): Promise<boolean> {
  // Windows session rows may retain native separators while the project catalog stores '/'.
  const projectPath = 'COALESCE(s.project_dir, s.working_dir)';
  const catalogPaths = process.platform === 'win32' ? `${projectPath}, replace(${projectPath}, char(92), '/')` : projectPath;
  const binding = await client.queryOne<{
    workingDir: string; identity: string | null; relocated: number | null;
    projectDir: string | null; projectIdentity: string | null;
  }>(
    `SELECT s.working_dir AS workingDir, s.project_dir AS projectDir, b.directory_identity AS identity,
      b.relocated, (SELECT MAX(r.directory_identity) FROM recent_workdirs r
        WHERE r.path IN (${catalogPaths}) HAVING COUNT(*) = 1) AS projectIdentity
     FROM sessions s LEFT JOIN relocated_task_workdirs b ON b.session_id = s.id AND b.working_dir = s.working_dir
     WHERE s.id = ? AND s.remote_host_id IS NULL AND s.workspace_kind = 'project'`,
    [sessionId],
  );
  if (!binding) return false;
  const rootDir = binding.projectDir ?? binding.workingDir;
  const atRoot = workingDirEquals(rootDir, binding.workingDir);
  const rootIdentity = atRoot ? binding.identity ?? binding.projectIdentity : null;
  const guarded = Boolean(binding.relocated || rootIdentity);
  if (requestedDir === storedTaskWorkdir) {
    if (!guarded) return false;
    requestedDir = binding.workingDir;
  }

  const remember = (identity: string) => client.exec(
    `INSERT INTO relocated_task_workdirs(session_id, working_dir, directory_identity)
     SELECT id, working_dir, ? FROM sessions WHERE id = ? AND project_dir IS ? AND working_dir = ?
     ON CONFLICT(session_id) DO UPDATE SET directory_identity = excluded.directory_identity,
     working_dir = excluded.working_dir, relocated = 0 WHERE working_dir <> excluded.working_dir`,
    [identity, sessionId, binding.projectDir, binding.workingDir],
  );
  if (!guarded) {
    if (!binding.identity && requestedDir && binding.projectDir && binding.projectIdentity &&
      workingDirEquals(requestedDir, binding.workingDir) && !atRoot) {
      const identify = async (dir: string) => {
        const entry = await lstat(dir, { bigint: true }).catch(() => null);
        if (!entry?.isDirectory() || entry.dev <= 0n || entry.ino <= 0n || entry.birthtimeNs <= 0n ||
          !workingDirEquals(await realpath(dir).catch(() => null), dir)) return null;
        return [entry.dev, entry.ino, entry.birthtimeNs].join(':');
      };
      const [root, cwd] = await Promise.all([identify(binding.projectDir), identify(requestedDir)]);
      if (root === binding.projectIdentity && cwd) await remember(cwd);
    }
    return false;
  }

  const stop = (reason: string): never => throwIpcError('PRECONDITION_FAILED',
    `此任务的原执行目录${reason}，已停止续跑。请检查原执行目录：${binding.workingDir}`);
  if (binding.relocated && !workingDirEquals(binding.workingDir, requestedDir)) return stop('与本次执行目录不一致');
  const expected = binding.relocated ? binding.identity : rootIdentity;
  if (!expected) return stop('身份无法确认');
  const current = await lstat(binding.workingDir, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' && !binding.relocated) return null;
    return stop(error.code === 'ENOENT' ? '已不存在' : '无法访问');
  });
  // A missing path alone does not establish a rename. Preserve ordinary recovery for that task.
  if (!current) return false;
  if (!current.isDirectory() || [current.dev, current.ino, current.birthtimeNs].join(':') !== expected) {
    return stop('已指向其他目录');
  }
  if (!binding.identity) await remember(expected);
  // Only a restored assignment must bypass the usual recovery and fallback checks.
  return Boolean(binding.relocated);
}
