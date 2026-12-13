import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertProjectRootSync } from '@cindy/maker-core/at-resources';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { readAtResourceRootGrants } from '../../../../desktop/src/main/projectDirectoryStore.js';
import { ownTeammateProjectState } from '../../../../desktop/src/main/scheduler-host/ownTeammateProject.js';
import { assertProjectWrite } from '../../../../desktop/src/main/utils/importProjectOperationLease.js';
import { requireObject, requireString, throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { readBoundedFileNoFollowSync } from '../../../../desktop/src/main/utils/readBoundedFile.js';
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

function gitMetadata(repo: string, file: string) {
  const bytes = readBoundedFileNoFollowSync(file, 16_384, { containWithin: repo }) ?? expired();
  return bytes.toString('utf8').replace(/\r?\n$/, '');
}

function checkoutDirectory(repo: string, directory: string) {
  const main = path.join(repo, '.git');
  for (let dir = directory; path.relative(repo, dir); dir = path.dirname(dir)) {
    const marker = path.join(dir, '.git');
    if (!fs.lstatSync(marker, { bigint: true, throwIfNoEntry: false })?.isFile()) continue;
    const match = /^gitdir: ([^\r\n\0]+)$/.exec(gitMetadata(repo, marker));
    if (!match) continue;
    const admin = path.resolve(dir, match[1]);
    if (path.relative(path.join(main, 'worktrees'), path.dirname(admin))) continue;
    if (path.relative(admin, fs.realpathSync.native(admin))) expired();
    const back = gitMetadata(repo, path.join(admin, 'gitdir'));
    const common = gitMetadata(repo, path.join(admin, 'commondir'));
    if (path.relative(marker, path.resolve(admin, back)) || path.relative(main, path.resolve(admin, common))) expired();
    return admin;
  }
  return main;
}

function affectsCheckout(repo: string, directory: string, branch?: string) {
  const admin = checkoutDirectory(repo, directory);
  if (!branch) return admin === path.join(repo, '.git');
  const head = gitMetadata(repo, path.join(admin, 'HEAD'));
  const attached = /^ref:\s+refs\/heads\/(.+)$/.exec(head);
  if (attached) return attached[1] === branch;
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(head)) expired();
  return false;
}

export function createProjectOperationRuntime(ports: ProjectOperationPorts) {
  const account = captureLocalRuntime(ports);
  const scheduler = ports.getScheduler() ?? expired();
  if (bound.has(scheduler)) expired();
  const documents = new WeakMap<object, string>();
  const requests = new AsyncLocalStorage<{
    context: HostIpcHandlerContext;
    token: string;
    recipient(): void;
    beforeWrite(): void;
  }>();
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
      assertWritable() {
        if (ports.getScheduler() !== scheduler) expired();
        ports.assertWritable();
        requests.getStore()?.beforeWrite();
      },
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
  });
  bound.add(scheduler);

  async function invoke<T>(context: HostIpcHandlerContext, work: () => Promise<T>,
    target?: { directory: string; git?: { requireIdle: boolean; branch?: string }; lookup?: boolean }) {
    const scope = account.request(context);
    const registration = scope.registration;
    const token = documents.get(registration) ?? randomUUID();
    documents.set(registration, token);
    if (!target?.lookup) scope.assertCurrent();
    const root = target && !target.lookup
      ? readAtResourceRootGrants([target.directory]).find(grant => !grant.attachmentScope)?.root ?? expired()
      : undefined;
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
    pendingImports: (context: HostIpcHandlerContext) => invoke(context, automation.pendingImports),
    async reconcile(context: HostIpcHandlerContext, input: unknown) {
      return project(context, input, (dir, body) => automation.reconcile(dir,
        body.approvedHash === undefined ? undefined : requireString(body.approvedHash, 'approvedHash')));
    },
    async upsertSchedule(context: HostIpcHandlerContext, input: unknown) {
      return project(context, input, (dir, body) => automation.upsertSchedule(dir,
        requireObject(body.config, 'config') as unknown as Parameters<typeof automation.upsertSchedule>[1]));
    },
    async removeSchedule(context: HostIpcHandlerContext, input: unknown) {
      return project(context, input, (dir, body) => automation.removeSchedule(dir, requireString(body.id, 'id')));
    },
    retire() {
      account.retire();
      return draining ??= sources.drain().finally(() => bound.delete(scheduler));
    },
  };
}
