import type Database from 'better-sqlite3';
import type { BigIntStats } from 'node:fs';

export interface RegisterDirectoryInput {
  path: string;
  lastUsedAt: number;
  identity: string;
  foldCase: boolean;
  configuredKeys?: string[] | null;
  registrationAlias?: string;
}

export function registerLocalDirectory(
  db: Database.Database,
  input: RegisterDirectoryInput,
  lstat: (path: string, options: { bigint: true }) => BigIntStats,
  realpath: (path: string) => string,
  worktreeContainers: readonly string[],
): string[] | null {
  const { path, identity, lastUsedAt, foldCase } = input;
  const windowsPath = /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\') || path.startsWith('//');
  const key = (value: string) => {
    const normalized = windowsPath ? value.replaceAll('\\', '/') : value;
    return foldCase ? normalized.toLowerCase() : normalized;
  };
  const matches = (left: string, right: string) => key(left) === key(right);
  const transaction = db.transaction(() => {
    const rows = db.prepare(
      'SELECT path, directory_identity AS identity FROM recent_workdirs ORDER BY last_used_at DESC, rowid ASC',
    ).all() as
      Array<{ path: string; identity: string | null }>;
    const fingerprint = (stat: BigIntStats) => [stat.dev, stat.ino, stat.birthtimeNs].join(':');
    const stat = lstat(path, { bigint: true });
    if (!stat.isDirectory() || !matches(realpath(path), path) || fingerprint(stat) !== identity) {
      throw new Error('Project directory changed during registration');
    }
    const destinations = rows.filter(row => matches(row.path, path));
    if (destinations.length) {
      const [destination, ...variants] = destinations;
      const retainedIdentity = destinations.every(row => row.identity === identity) ? identity : null;
      db.prepare('UPDATE recent_workdirs SET last_used_at = MAX(last_used_at, ?), directory_identity = ? WHERE path = ?')
        .run(lastUsedAt, retainedIdentity, destination!.path);
      if (variants.length) {
        const remove = db.prepare('DELETE FROM recent_workdirs WHERE path = ?');
        for (const row of variants) remove.run(row.path);
      }
      return null;
    }
    const sources = rows.filter(row => row.identity === identity);
    const source = sources.length === 1 ? sources[0]!.path : null;
    const register = () => {
      db.prepare('INSERT INTO recent_workdirs (path, last_used_at, directory_identity) VALUES (?, ?, ?)')
        .run(path, lastUsedAt, identity);
      return null;
    };
    if (!source || input.configuredKeys === null || input.configuredKeys?.some(project =>
      matches(project, 'local:' + source) || matches(project, 'local:' + path))) return register();
    try {
      const previous = lstat(source, { bigint: true });
      if (!previous.isDirectory() || fingerprint(previous) !== identity ||
        source.toLowerCase() !== path.toLowerCase() || realpath(source) !== realpath(path)) return register();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return register();
    }
    const sessions = db.prepare(`SELECT id, working_dir AS workingDir, project_dir AS projectDir
      FROM sessions WHERE remote_host_id IS NULL AND workspace_kind = 'project'`).all() as
      Array<{ id: string; workingDir: string | null; projectDir: string | null }>;
    const sessionIds: string[] = [];
    for (const session of sessions) {
      const belongsTo = (root: string) => {
        if (session.projectDir != null) return matches(session.projectDir, root);
        if (!session.workingDir) return false;
        return matches(session.workingDir, root) || worktreeContainers.some(container =>
          key(session.workingDir!).startsWith(key(root + '/' + container + '/')));
      };
      if (belongsTo(path)) return register();
      if (belongsTo(source)) sessionIds.push(session.id);
    }
    const aliases = db.prepare('SELECT project_key AS projectKey, alias FROM project_aliases').all() as
      Array<{ projectKey: string; alias: string }>;
    const previousAliases = aliases.filter(row => matches(row.projectKey, 'local:' + source));
    const destinationAliases = aliases.filter(row => matches(row.projectKey, 'local:' + path));
    if (previousAliases.length > 1 || destinationAliases.length > 1 ||
      (destinationAliases.length && destinationAliases[0]!.alias !== input.registrationAlias)) return register();
    if (previousAliases.length && destinationAliases.length) {
      db.prepare('DELETE FROM project_aliases WHERE project_key = ?').run(destinationAliases[0]!.projectKey);
    }
    db.prepare('UPDATE recent_workdirs SET path = ?, last_used_at = MAX(last_used_at, ?) WHERE path = ?')
      .run(path, lastUsedAt, source);
    const update = db.prepare('UPDATE sessions SET project_dir = ? WHERE id = ?');
    const remember = db.prepare(`INSERT INTO relocated_task_workdirs(session_id, working_dir, directory_identity, relocated)
      VALUES (?, ?, ?, 1) ON CONFLICT(session_id) DO UPDATE SET relocated = 1,
      directory_identity = CASE WHEN working_dir = excluded.working_dir THEN
        COALESCE(directory_identity, excluded.directory_identity) ELSE excluded.directory_identity END,
      working_dir = excluded.working_dir`);
    const affected = new Set(sessionIds);
    for (const session of sessions) {
      if (!affected.has(session.id)) continue;
      update.run(path, session.id);
      const cwd = session.workingDir;
      if (cwd) remember.run(session.id, cwd, matches(cwd, source) ? identity : null);
    }
    if (previousAliases.length) {
      db.prepare('UPDATE project_aliases SET project_key = ? WHERE project_key = ?')
        .run('local:' + path, previousAliases[0]!.projectKey);
    }
    return sessionIds;
  });
  return transaction.immediate();
}
