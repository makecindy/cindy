import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { and, eq, isNotNull } from 'drizzle-orm';
import { assertProjectRootSync, resolvePersistedProjectRootSync } from '@cindy/maker-core/at-resources';
import { sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { schedules, sessions } from '../../../../desktop/src/main/localDb/schema.js';
import { readAtResourceRootGrants } from '../../../../desktop/src/main/projectDirectoryStore.js';
import { ownTeammateProjectState } from '../../../../desktop/src/main/scheduler-host/ownTeammateProject.js';
import { assertProjectWrite } from '../../../../desktop/src/main/utils/importProjectOperationLease.js';
import { requireObject, requireString, throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { readBoundedFileNoFollowSync } from '../../../../desktop/src/main/utils/readBoundedFile.js';
import { getManagedWorktreeBasePath } from '../../../../desktop/src/shared/managedWorktreePaths.js';
import { normalizeWorkingDirForStorage } from '../../../../desktop/src/shared/workingDir.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { createHostImportProjectSources } from '../import-project-sources.js';
import { captureLocalRuntime, type LocalRuntimePorts } from './sessionRecordsRuntime.js';

type Sources = ReturnType<typeof createHostImportProjectSources>;
type Automation = Parameters<Sources['projectAutomation']>[0];
type Session = {
  id: string;
  workDir: string;
  remoteHostId?: string | null;
  isTurnRunning(): boolean;
  listBackgroundTasks(): readonly unknown[];
};
export interface ProjectOperationPorts extends LocalRuntimePorts {
  admission: Parameters<typeof createHostImportProjectSources>[0]['admission'];
  getScheduler(): Automation['scheduler'] | null;
  logger: Automation['logger'];
  supportsDesktopNotification: boolean;
  validateSchedule: NonNullable<Automation['validateSchedule']>;
  validateProjectWorkspace: NonNullable<Automation['validateProjectWorkspace']>;
  listActiveSessions(): readonly Session[];
  getSessionMeta(id: string): Promise<{ title?: string | null } | null | undefined>;
  isSessionInTurn(id: string): boolean;
  hasPendingQueuedWork(id: string): boolean;
  getClaudeSessionBackgroundActivity(id: string): boolean;
}

const bound = new WeakSet<Automation['scheduler']>();

function expired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Project operation no longer available');
}

function inside(root: string, dir: string) {
  const relative = path.relative(root, dir);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function gitMetadata(base: string, file: string) {
  let bytes: Buffer | null;
  try { bytes = readBoundedFileNoFollowSync(file, 16_384, { containWithin: base }); }
  catch { expired(); }
  if (!bytes) expired();
  return bytes.toString('utf8').replace(/\r?\n$/, '');
}

function linkedAdmin(base: string, marker: string, expectedCommon?: string) {
  const match = /^gitdir: ([^\r\n\0]+)$/.exec(gitMetadata(base, marker));
  if (!match) return expectedCommon ? null : expired();
  const rawAdmin = path.resolve(path.dirname(marker), match[1]);
  if (expectedCommon) {
    let parent: string;
    try { parent = fs.realpathSync.native(path.dirname(rawAdmin)); } catch { return null; }
    if (path.relative(path.join(expectedCommon, 'worktrees'), parent)) return null;
  }
  if (!fs.lstatSync(rawAdmin, { bigint: true, throwIfNoEntry: false })?.isDirectory()) expired();
  const admin = fs.realpathSync.native(rawAdmin);
  const back = path.resolve(admin, gitMetadata(admin, path.join(admin, 'gitdir')));
  if (!fs.lstatSync(back, { bigint: true, throwIfNoEntry: false })?.isFile()
    || path.relative(marker, fs.realpathSync.native(back))) expired();
  const rawCommon = path.resolve(admin, gitMetadata(admin, path.join(admin, 'commondir')));
  if (!fs.lstatSync(rawCommon, { bigint: true, throwIfNoEntry: false })?.isDirectory()) expired();
  const common = fs.realpathSync.native(rawCommon);
  if (expectedCommon && path.relative(expectedCommon, common)) expired();
  if (path.relative(path.join(common, 'worktrees'), path.dirname(admin))) expired();
  return { admin, common };
}

function repoCheckout(repo: string) {
  const marker = path.join(repo, '.git');
  const stat = fs.lstatSync(marker, { bigint: true, throwIfNoEntry: false });
  if (stat?.isDirectory()) return { admin: marker, common: marker };
  if (stat?.isFile()) return linkedAdmin(repo, marker)!;
  expired();
}

function checkoutDirectory(repo: string, directory: string) {
  const base = repoCheckout(repo);
  for (let dir = directory; path.relative(repo, dir); dir = path.dirname(dir)) {
    const marker = path.join(dir, '.git');
    if (!fs.lstatSync(marker, { bigint: true, throwIfNoEntry: false })?.isFile()) continue;
    const linked = linkedAdmin(repo, marker, base.common);
    if (linked) return { admin: linked.admin, repoAdmin: base.admin };
  }
  return { admin: base.admin, repoAdmin: base.admin };
}

function affectsCheckout(repo: string, directory: string, branch?: string) {
  const { admin, repoAdmin } = checkoutDirectory(repo, directory);
  if (!branch) return !path.relative(repoAdmin, admin);
  const head = gitMetadata(admin, path.join(admin, 'HEAD'));
  const attached = /^ref:\s+refs\/heads\/(.+)$/.exec(head);
  if (attached) return attached[1] === branch;
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(head)) expired();
  return false;
}

export function createProjectOperationRuntime(ports: ProjectOperationPorts) {
  const account = captureLocalRuntime(ports);
  const database = getCurrentDbClientSnapshot() ?? expired();
  const scheduler = ports.getScheduler() ?? expired();
  if (bound.has(scheduler)) expired();
  const documents = new WeakMap<object, string>();
  const scans = new Set<Promise<unknown>>();
  const requests = new AsyncLocalStorage<{
    context: HostIpcHandlerContext;
    token: string;
    recipient(): void;
    beforeWrite(): void;
  }>();
  function assertWritable() {
    if (ports.getScheduler() !== scheduler) expired();
    ports.assertWritable();
    requests.getStore()?.beforeWrite();
  }
  function registeredProject(directory: string) {
    return readAtResourceRootGrants([directory]).some(grant => !grant.attachmentScope);
  }
  async function listRegisteredWorkingDirs() {
    const db = database.client.drizzleWithPreSend?.(assertWritable) ?? database.client.drizzle;
    const found = new Map<string, string>();
    const seen = new Set<string>();
    const add = async (workingDir: string | null | undefined) => {
      if (!workingDir || !path.isAbsolute(workingDir)) return;
      const resolved = path.resolve(workingDir);
      const spelling = normalizeWorkingDirForStorage(resolved) ?? resolved;
      if (seen.has(spelling)) return;
      seen.add(spelling);
      if (!registeredProject(workingDir)) return;
      let physical: string;
      try { physical = await fs.promises.realpath(workingDir); }
      catch { physical = resolved; }
      const normalized = normalizeWorkingDirForStorage(physical) ?? physical;
      if (getManagedWorktreeBasePath(normalized) || getManagedWorktreeBasePath(spelling)) return;
      const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
      if (!found.has(key)) found.set(key, workingDir);
    };
    assertWritable();
    const projectSchedules = await db
      .select({ workingDir: schedules.workingDir })
      .from(schedules)
      .where(and(eq(schedules.source, 'project'), isNotNull(schedules.workingDir)));
    for (const row of projectSchedules) await add(row.workingDir);
    assertWritable();
    const projectSessions = await db
      .select({ workingDir: sessions.workingDir, projectDir: sessions.projectDir, remoteHostId: sessions.remoteHostId })
      .from(sessions)
      .where(isNotNull(sessions.workingDir));
    for (const row of projectSessions) {
      if (row.remoteHostId) continue;
      await add(row.workingDir);
      await add(sessionProjectDirectory(row));
    }
    return [...found.values()];
  }
  function busy(session: Session) {
    return session.isTurnRunning() || session.listBackgroundTasks().length > 0 ||
      ports.isSessionInTurn(session.id) || ports.hasPendingQueuedWork(session.id) ||
      ports.getClaudeSessionBackgroundActivity(session.id);
  }
  function assertIdle(repo: string, branch?: string) {
    for (const session of ports.listActiveSessions()) {
      if (session.remoteHostId || !session.workDir || !busy(session)) continue;
      let directory: string;
      try { directory = fs.realpathSync.native(session.workDir); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !inside(repo, session.workDir)) continue;
        throw error;
      }
      if (inside(repo, directory) && affectsCheckout(repo, directory, branch))
        throwIpcError('PRECONDITION_FAILED', 'Project has active tasks');
    }
  }
  const sources = createHostImportProjectSources({
    profileDir: account.profile,
    admission() {
      const request = requests.getStore();
      if (request) request.recipient();
      else account.deliver();
      return ports.admission();
    },
    authority: {
      readOwnerStamp: getActiveDataOwnerPushStamp,
      isOwnerBoundaryPending: isAppSessionBoundaryPending,
      profileHoldGeneration: () => ports.profileHoldGeneration(),
      assertWritable,
    },
  });
  const git = sources.worktree<HostIpcHandlerContext>({
    isDeviceLinkInvoke: () => false,
    assertTrustedAppRendererEvent(context) {
      const request = requests.getStore() ?? expired();
      if (context !== request.context) expired();
      request.recipient();
    },
    getCallerScope() {
      const request = requests.getStore() ?? expired();
      request.recipient();
      return request.token;
    },
    async listActivity() {
      return Promise.all(ports.listActiveSessions().filter(session => session.workDir).map(async session => ({
        id: session.id, workDir: session.workDir, remoteHostId: session.remoteHostId,
        name: (await ports.getSessionMeta(session.id))?.title || session.id, running: busy(session),
      })));
    },
  });
  const automation = sources.projectAutomation({
    scheduler, storage: scheduler, logger: ports.logger,
    getTeammateProjectState: ownTeammateProjectState,
    supportsDesktopNotification: ports.supportsDesktopNotification,
    async validateSchedule(input, config) {
      assertProjectWrite();
      await ports.validateSchedule(input, config);
      assertProjectWrite();
    },
    async validateProjectWorkspace(workingDir) {
      assertProjectWrite();
      await ports.validateProjectWorkspace(workingDir);
      assertProjectWrite();
    },
  });
  bound.add(scheduler);

  async function invoke<T>(context: HostIpcHandlerContext, work: () => Promise<T>,
    target?: { directory: string; git?: { requireIdle: boolean; branch?: string }; lookup?: boolean }) {
    const scope = account.request(context);
    const registration = scope.registration;
    const token = documents.get(registration) ?? randomUUID();
    documents.set(registration, token);
    if (!target?.lookup) scope.assertCurrent();
    const persistedRoot = target && !target.lookup
      ? readAtResourceRootGrants([target.directory]).find(grant => !grant.attachmentScope)?.root ?? expired()
      : undefined;
    let root = persistedRoot;
    if (persistedRoot) {
      try {
        root = resolvePersistedProjectRootSync(persistedRoot);
      } catch {
      }
    }
    let pending = false;
    function recipient() {
      if (!pending) return scope.assertDelivery();
      account.deliver();
      registration.signal.throwIfAborted();
      context.signal.throwIfAborted();
      if (context.callerDocument !== registration.document || !context.assertCallerAuthorized) expired();
      context.assertCallerAuthorized();
    }
    function beforeWrite() {
      if (target?.lookup) expired();
      if (root) {
        assertProjectRootSync(root);
        if (target?.git?.requireIdle) assertIdle(root.canonical, target.git.branch);
      }
      if (!pending) return scope.assertCurrent();
      recipient();
      if (scope.generation !== ports.profileHoldGeneration()) expired();
    }
    const result = await requests.run({ context, token, recipient, beforeWrite }, work);
    scope.assertDelivery();
    pending = !!target?.git && !!result && typeof result === 'object' && 'pending' in result;
    return result;
  }

  function project<T>(context: HostIpcHandlerContext, input: unknown,
    work: (directory: string, body: Record<string, unknown>) => Promise<T>) {
    const body = requireObject(structuredClone(input));
    const directory = requireString(body.workingDir, 'workingDir');
    return invoke(context, () => work(directory, body), { directory });
  }
  let draining: Promise<void> | undefined;
  return {
    async checkout(context: HostIpcHandlerContext, input: unknown) {
      const body = requireObject(structuredClone(input));
      return invoke(context, () => git.checkout(context, body), {
        directory: requireString(body.baseRepo, 'baseRepo'), lookup: body.action === 'result',
        git: { requireIdle: body.action !== 'status' },
      });
    },
    async syncBranch(context: HostIpcHandlerContext, input: unknown) {
      const body = requireObject(structuredClone(input));
      return invoke(context, () => git.sync(context, body), {
        directory: requireString(body.baseRepo, 'baseRepo'), lookup: !!body.operationId,
        git: { requireIdle: true, branch: requireString(body.branch, 'branch') },
      });
    },
    pendingImports(context: HostIpcHandlerContext) {
      const scan = invoke(context, async () => {
        const pending = [];
        for (const workingDir of await listRegisteredWorkingDirs()) {
          if (!registeredProject(workingDir)) continue;
          try {
            const result = await automation.reconcile(workingDir);
            if (result.pendingImport) pending.push(result.pendingImport);
          } catch (error) {
            assertWritable();
            if (!registeredProject(workingDir)) continue;
            throw error;
          }
        }
        return pending;
      });
      scans.add(scan);
      void scan.then(() => scans.delete(scan), () => scans.delete(scan));
      return scan;
    },
    async reconcile(context: HostIpcHandlerContext, input: unknown) {
      return project(context, input, (dir, body) => automation.reconcile(dir,
        body.approvedHash === undefined ? undefined : requireString(body.approvedHash, 'approvedHash')));
    },
    async upsertSchedule(context: HostIpcHandlerContext, input: unknown) {
      return project(context, input, (dir, body) => automation.upsertSchedule(dir,
        requireObject(body.config, 'config') as unknown as Parameters<typeof automation.upsertSchedule>[1],
        { keepUnreadable: true }));
    },
    async removeSchedule(context: HostIpcHandlerContext, input: unknown) {
      return project(context, input, (dir, body) => automation.removeSchedule(dir, requireString(body.id, 'id')));
    },
    retire() {
      account.retire();
      return draining ??= Promise.all([sources.drain(), Promise.allSettled([...scans])])
        .then(() => undefined)
        .finally(() => bound.delete(scheduler));
    },
  };
}
