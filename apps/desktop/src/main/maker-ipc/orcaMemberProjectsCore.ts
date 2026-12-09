import fs from 'node:fs/promises';
import path from 'node:path';
import { assertProjectRoot, assertProjectRootSync, captureProjectRoot, type ProjectRootIdentity } from '@cindy/maker-core/at-resources';
import { readAtResourceRootGrants } from '../projectDirectoryStore.js';
import { listAtResourceProjectRoots } from './atResourceProjectRoots.js';
import { eq } from 'drizzle-orm';
import type { CurrentDbClientSnapshot } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { listRegisteredProjectPaths, registrationGeneration } from '../localDb/ipc/recentWorkdirsCore.js';
import { normalizedProjectPath, readWorkerProjectContextCore } from './orcaWorkerProjectContextCore.js';
import { probeWorkerProject } from './orcaWorkerWorktreeCore.js';
import { resolveWorkerInheritedDirectory, resolveSessionGitDirLive } from '../git-context/sessionDirResolver.js';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';
import { throwIpcError } from '../utils/ipcValidate.js';

function ownerRecents(profile: string, owner: string): string[] {
  const file = path.join(profile, 'orca-worker-projects.json');
  try {
    const bytes = readBoundedFileNoFollowSync(file, 1024 * 1024);
    const dirs: unknown = bytes && JSON.parse(bytes.toString('utf8'))?.byOwner?.[owner];
    return Array.isArray(dirs) ? dirs.filter((dir): dir is string => typeof dir === 'string' && path.isAbsolute(dir)).slice(0, 10) : [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function createMemberProjectReader(profileDir: string, owner: CurrentDbClientSnapshot | null, host?: { checkMigration(): void }) {
  return async (id: unknown, directory: unknown, remote: boolean, check: () => void,
    picked?: ProjectRootIdentity, deliver?: (prepare: () => Promise<() => void>) => void) => {
    check();
    if (!owner) throwIpcError('OWNER_CHANGED', 'Account changed');
    if (typeof id !== 'string' || !id.trim() || id.length > 128) throwIpcError('INVALID_PARAMS', 'Lead session required');
    if (directory !== undefined && (typeof directory !== 'string' || !path.isAbsolute(directory) || directory.length > 32768 || directory.split(/[\\/]/).includes('..')))
      throwIpcError('INVALID_PARAMS', 'Absolute project directory required');
    const db = owner.client;
    const readLead = async () => {
      const [lead] = await db.drizzle.select({ id: sessions.id, workingDir: sessions.workingDir, worktreePath: sessions.worktreePath,
        workspaceKind: sessions.workspaceKind, remoteHostId: sessions.remoteHostId, status: sessions.status })
        .from(sessions).where(eq(sessions.id, id)).limit(1);
      check();
      if (!lead || lead.remoteHostId || lead.status !== 'active') throwIpcError('NOT_FOUND', 'Local session unavailable');
      return lead;
    };
    const lead = await readLead();
    const roots = await listRegisteredProjectPaths(db);
    check();
    const allowed = (dir: string, registered: string[], session: typeof lead) =>
      [session.workingDir, session.worktreePath, ...registered].some(p => p && normalizedProjectPath(p) === normalizedProjectPath(dir));
    const preparations: (() => Promise<() => void>)[] = [];
    deliver?.(async () => {
      const guards = await Promise.all(preparations.map(prepare => prepare()));
      return () => { check(); for (const guard of guards) guard(); };
    });
    const probe = async (dir: string) => {
      check();
      if (!dir) return probeWorkerProject('');
      const inherited = allowed(dir, [], lead);
      const pickedHere = !remote && picked?.path === dir ? picked : undefined;
      const grant = inherited || pickedHere ? undefined : (await listAtResourceProjectRoots(dir, check, host?.checkMigration))[0];
      check();
      if (!inherited && !pickedHere && !grant) throwIpcError('PERMISSION_DENIED', 'Select a registered project');
      let root: ProjectRootIdentity;
      try {
        root = grant ?? pickedHere ?? await captureProjectRoot(dir);
        await assertProjectRoot(root);
      } catch (error) {
        if (inherited && await fs.lstat(dir).then(() => false, error => error.code === 'ENOENT')) {
          check();
          return { ...await probeWorkerProject(''), directory: dir };
        }
        throwIpcError('PERMISSION_DENIED', 'Project directory changed');
      }
      const prepare = async () => {
        const latest = await readLead();
        if (inherited && !allowed(dir, [], latest)) throwIpcError('PERMISSION_DENIED', 'Session project changed');
        const verifyGrant = grant && await grant.prepareReply(check);
        return () => { check(); verifyGrant?.(); assertProjectRootSync(root); };
      };
      (await prepare())();
      const result = await probeWorkerProject(root.canonical, true, () => { check(); assertProjectRootSync(root); }, !!host);
      (await prepare())();
      preparations.push(prepare);
      return { ...result, directory: dir };
    };
    if (typeof directory === 'string') return probe(directory);
    const result = await readWorkerProjectContextCore(lead, {
      inherit: value => resolveWorkerInheritedDirectory(value, {
        infer: input => {
          check();
          return resolveSessionGitDirLive(input, { authorizeDir: async dir => { check(); return allowed(dir, roots, lead); },
            detect: async dir => { check(); if (!allowed(dir, roots, lead)) throwIpcError('PERMISSION_DENIED', 'Unknown worktree');
              const detector = await import('../worktree/detectCwd.js');
              return host ? detector.detectCwdForHostRead(dir, {}) : detector.detectCwd(dir); } });
        }, probe,
      }),
      recentDirectories: async limit => [...ownerRecents(profileDir, owner.userId), ...roots.slice(0, limit)],
      realpath: dir => fs.realpath(dir),
      isDirectory: dir => fs.stat(dir).then(stat => stat.isDirectory(), () => false),
    }, remote);
    const listedRoots = new Set(result.projects.map(project => normalizedProjectPath(project.path)));
    const included = roots.filter(root => listedRoots.has(normalizedProjectPath(root)));
    const granted = readAtResourceRootGrants(included).filter(grant => !grant.attachmentScope);
    preparations.push(async () => {
      const generation = registrationGeneration(db);
      const current = new Set((await listRegisteredProjectPaths(db)).map(normalizedProjectPath));
      check();
      if (included.some(root => !current.has(normalizedProjectPath(root))))
        throwIpcError('PERMISSION_DENIED', 'Project registration changed');
      return () => {
        check();
        for (let cursor = generation; cursor.removal; cursor = cursor.removal.next) {
          if (listedRoots.has(normalizedProjectPath(cursor.removal.path)))
            throwIpcError('PERMISSION_DENIED', 'Project registration changed');
        }
        const currentGrants = readAtResourceRootGrants(included);
        for (const grant of granted) {
          if (!currentGrants.some(item => item.project === grant.project && !item.attachmentScope &&
            item.root.canonical === grant.root.canonical && item.root.ancestors.length === grant.root.ancestors.length &&
            item.root.ancestors.every((part, i) => part === grant.root.ancestors[i])))
            throwIpcError('PERMISSION_DENIED', 'Project registration changed');
        }
      };
    });
    check();
    return result;
  };
}
