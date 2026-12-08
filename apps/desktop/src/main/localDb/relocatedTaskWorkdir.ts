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
  const binding = await client.queryOne<{
    workingDir: string; identity: string | null; relocated: number | null;
    projectDir: string | null; projectIdentity: string | null;
  }>(
    `SELECT s.working_dir AS workingDir, s.project_dir AS projectDir, b.directory_identity AS identity,
      b.relocated, r.directory_identity AS projectIdentity
     FROM sessions s LEFT JOIN relocated_task_workdirs b ON b.session_id = s.id AND b.working_dir = s.working_dir
     LEFT JOIN recent_workdirs r ON r.path = s.project_dir
     WHERE s.id = ? AND s.remote_host_id IS NULL AND s.workspace_kind = 'project'`,
    [sessionId],
  );
  if (!binding) return false;
  if (requestedDir === storedTaskWorkdir) {
    if (!binding.relocated) return false;
    requestedDir = binding.workingDir;
  }
  if (!binding.relocated) {
    if (!binding.identity && requestedDir && binding.projectDir && binding.projectIdentity &&
      workingDirEquals(requestedDir, binding.workingDir) && !workingDirEquals(requestedDir, binding.projectDir)) {
      const identify = async (dir: string) => {
        const entry = await lstat(dir, { bigint: true }).catch(() => null);
        if (!entry?.isDirectory() || entry.dev <= 0n || entry.ino <= 0n || entry.birthtimeNs <= 0n ||
          !workingDirEquals(await realpath(dir).catch(() => null), dir)) return null;
        return [entry.dev, entry.ino, entry.birthtimeNs].join(':');
      };
      const [root, cwd] = await Promise.all([identify(binding.projectDir), identify(requestedDir)]);
      if (root === binding.projectIdentity && cwd) {
        await client.exec(`INSERT INTO relocated_task_workdirs(session_id, working_dir, directory_identity)
          SELECT id, working_dir, ? FROM sessions WHERE id = ? AND project_dir = ? AND working_dir = ?
          ON CONFLICT(session_id) DO UPDATE SET directory_identity = excluded.directory_identity,
          working_dir = excluded.working_dir, relocated = 0 WHERE working_dir <> excluded.working_dir`,
          [cwd, sessionId, binding.projectDir, binding.workingDir]);
      }
    }
    return false;
  }
  const stop = (reason: string): never => throwIpcError('PRECONDITION_FAILED',
    `项目改名后，此任务的原执行目录${reason}，已停止续跑。请检查原执行目录：${binding.workingDir}`);
  if (!requestedDir || !workingDirEquals(binding.workingDir, requestedDir)) return stop('与本次执行目录不一致');
  if (!binding.identity) return stop('身份无法确认');
  const current = await lstat(requestedDir, { bigint: true }).catch((error: NodeJS.ErrnoException) =>
    stop(error.code === 'ENOENT' ? '已不存在' : '无法访问'));
  if (!current.isDirectory() || [current.dev, current.ino, current.birthtimeNs].join(':') !== binding.identity) {
    return stop('已指向其他目录');
  }
  return true;
}
