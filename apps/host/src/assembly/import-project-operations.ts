import { AsyncLocalStorage } from 'node:async_hooks';
import { startHostImportProbe } from '../agent/import-project-probe.js';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createCheckoutHandler } from '../../../desktop/src/main/worktree/checkoutHandler.js';
import { createBranchSyncHandlers, parseBranchSyncRequest } from '../../../desktop/src/main/worktree/branchSyncHandlers.js';
import { withWorktreeGitAdmission } from '../../../desktop/src/main/worktree/gitExec.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { BRANCH_SYNC_ERROR_PREFIX, type BranchSyncReply } from '../../../desktop/src/shared/worktreeBranchSync.js';
import { importExecution, type BoundImportAttachment, type DirectoryPorts, type ImportRuntime } from '../../../desktop/src/main/session-import/sessionImportOwnership.js';
import type { OriginalSessionsPorts } from '../../../desktop/src/main/session-import/originalSessionsCore.js';
import { assertProjectWrite, projectOperationPath } from '../../../desktop/src/main/utils/importProjectOperationLease.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { DrizzleScheduleStorage, withCommittedProjectScheduleRead } from '../../../desktop/src/main/scheduler-host/storage.js';
import { ProjectAutomationLoader } from '../../../desktop/src/main/scheduler-host/project-automation-loader.js';
import { createProjectOperationLease, type ProjectOperationResource } from '../../../desktop/src/main/utils/importProjectOperationLease.js';
import { guardDrizzleWriteSession, runWithScheduleWriteGuard } from '../agent/scheduler-call-context.js';
import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';

type LoaderPorts = ConstructorParameters<typeof ProjectAutomationLoader>[0];
type StoragePorts = ConstructorParameters<typeof DrizzleScheduleStorage>;
type Operation = { client: DbClient; assertWrite(): void; assertReply(): void; committedReadFailure?: { error: unknown } };

export function createImportProjectOperations(ports: {
  profileDir: string;
  lockRoot: string;
  capture(): { lease: DomainAdmissionLease & { assertReply(): void }; client: DbClient };
  pin(directory: string): ProjectOperationResource;
  bindAttachment?(file: string): BoundImportAttachment | null;
  pinImport?(directory: string): ProjectOperationResource;
  pinGit?(checkout: string): ProjectOperationResource;
  confirmLegacy?(sender: unknown): boolean;
}) {
  const scope = new AsyncLocalStorage<Operation>();
  const pending = new Set<Promise<unknown>>();
  let retired = false;
  function captureOperation(): Operation {
    if (retired) throw Error('Project operation unavailable');
    const { client, lease } = ports.capture();
    const checkLease = captureDomainAdmission(ports.profileDir, lease);
    return { client, assertReply() {
      if (retired) throw Error('Project operation unavailable');
      lease.assertReply();
    }, assertWrite() {
      if (retired) throw Error('Project operation unavailable');
      checkLease();
    } };
  }
  function captureReplyAdmission() {
    if (retired) throw Error('Project operation unavailable');
    const { lease } = ports.capture();
    const checkLease = captureDomainAdmission(ports.profileDir, { profile: lease.profile, assertCurrent: () => lease.assertReply() });
    return () => {
      if (retired) throw Error('Project operation unavailable');
      checkLease();
    };
  }
  function current() {
    const active = scope.getStore();
    if (!active || retired) throw new Error('Project operation unavailable');
    active.assertWrite();
    return active;
  }
  function assertWrite() { current(); assertProjectWrite(); }
  function guardedDb(client: DbClient, check: () => void) {
    return client.drizzleWithPreSend?.(check) ?? guardDrizzleWriteSession(client.drizzle, check);
  }
  function getDb() {
    return guardedDb(current().client, assertWrite);
  }
  const resources = createProjectOperationLease({ lockRoot: ports.lockRoot, capture: () => {
    const active = current();
    return () => { current(); active.assertWrite(); };
  }, pin(directory) {
    const active = current();
    const resource = ports.pin(directory);
    return { identity: resource.identity, pathFor: path => resource.pathFor(path), close: () => resource.close(),
      assertCurrent() {
        if (active.committedReadFailure) throw active.committedReadFailure.error;
        resource.assertCurrent();
      } };
  } });
  const importResources = ports.pinImport ? createProjectOperationLease({
    lockRoot: ports.lockRoot, capture: () => current().assertWrite, pin: ports.pinImport,
  }) : resources;
  const gitResources = createProjectOperationLease({
    lockRoot: ports.lockRoot, capture: () => current().assertWrite,
    pin(repo) {
      if (!ports.pinGit) throw Error('Git directory binding unavailable');
      return ports.pinGit(repo);
    },
  });
  const runGit = <T>(repo: string, task: () => Promise<T>) => execute(() => gitResources.run(repo, () => {
    const active = current();
    return withWorktreeGitAdmission(assertProjectWrite, task, projectOperationPath, {
      assertCurrent() { active.assertReply(); projectOperationPath(repo, true); },
      bindCwd: dir => projectOperationPath(dir, true),
    });
  }));
  function trackOperation<T>(result: Promise<T>): Promise<T> {
    pending.add(result);
    void result.then(() => pending.delete(result), () => pending.delete(result));
    return result;
  }
  function execute<T>(work: () => Promise<T>): Promise<T> {
    const active = captureOperation();
    return trackOperation(scope.run(active, async () => {
      const result = await work();
      active.assertReply();
      return result;
    }));
  }
  return {
    confirmLegacy(sender: unknown) {
      return execute(async () => {
        if (!ports.confirmLegacy) throw Error('Original migration window unavailable');
        assertWrite();
        return ports.confirmLegacy(sender);
      });
    },
    worktree<Event>(deps: Parameters<typeof createCheckoutHandler<Event>>[0]) {
      const checkout = createCheckoutHandler({ ...deps, runOperation: runGit, captureReadAdmission: captureReplyAdmission });
      type ReplyOrigin = { owner: string; assertReply(): void; released: Promise<void> };
      type SyncCall = { origin: ReplyOrigin; operation?: { id: string; outcome: Promise<unknown> } };
      const calling = new AsyncLocalStorage<SyncCall>();
      const origins = new Map<string, ReplyOrigin>();
      const sync = createBranchSyncHandlers({
        ...deps,
        getCallerScope: () => calling.getStore()?.origin.owner ?? deps.getCallerScope(),
        resultReady(id, outcome) {
          const call = calling.getStore();
          if (!call) return origins.get(id)?.released;
          call.operation = { id, outcome };
          origins.set(id, call.origin);
          return call.origin.released;
        },
      }).sync;
      const settledOrigins = new Map<string, ReturnType<typeof setTimeout>>();
      function forgetOrigin(id: string) {
        clearTimeout(settledOrigins.get(id));
        settledOrigins.delete(id);
        origins.delete(id);
      }
      function settleOrigin(id: string) {
        const timer = setTimeout(() => forgetOrigin(id), 5 * 60_000);
        timer.unref?.();
        settledOrigins.set(id, timer);
        if (settledOrigins.size > 64) forgetOrigin(settledOrigins.keys().next().value!);
      }
      function replyAdmission(origin: ReplyOrigin, assertCurrent: () => void) {
        return () => {
          assertCurrent();
          origin.assertReply();
          if (deps.getCallerScope() !== origin.owner) throwIpcError('INTERNAL', BRANCH_SYNC_ERROR_PREFIX + 'changed');
        };
      }
      async function deliver<T>(response: Promise<T>, admit: () => void): Promise<T> {
        try { return await response; } finally { admit(); }
      }
      return { checkout, sync(event: Event, input: unknown) {
        if (!deps.isDeviceLinkInvoke()) deps.assertTrustedAppRendererEvent(event);
        const req = parseBranchSyncRequest(input);
        const args = input as { operationId?: string; waitForResult?: boolean };
        const assertReply = captureReplyAdmission();
        const owner = deps.getCallerScope();
        if (!owner) throw Error('Git owner unavailable');
        if (args.operationId) {
          const origin = origins.get(args.operationId);
          if (!origin || origin.owner !== owner) throwIpcError('INTERNAL', BRANCH_SYNC_ERROR_PREFIX + 'changed');
          const admit = replyAdmission(origin, assertReply);
          admit();
          return trackOperation(deliver(sync(event, input), admit));
        }
        const released = Promise.withResolvers<void>();
        const origin = { owner, assertReply, released: released.promise };
        const accepted = Promise.withResolvers<BranchSyncReply>();
        const call: SyncCall = { origin };
        let direct: BranchSyncReply | undefined;
        const work = runGit(req.baseRepo, () => calling.run(call, async () => {
          const first = sync(event, input);
          if (!call.operation) {
            direct = await first;
            return;
          }
          accepted.resolve(first);
          await call.operation.outcome;
        }));
        function finish(error?: unknown) {
          released.resolve();
          if (call.operation) settleOrigin(call.operation.id);
          else if (direct) accepted.resolve(direct);
          else accepted.reject(error);
        }
        void work.then(() => finish(), finish);
        return deliver(accepted.promise, replyAdmission(origin, assertReply));
      } };
    },
    sessionImport(runtime: ImportRuntime & Pick<DirectoryPorts, 'scanPaths'>, probeEntry: string | undefined, resourceRoot: string,
      sources?: readonly import('../../../desktop/src/main/session-import/types.js').SourceAdapter[]) {
      function assertImportOwner() {
        const snapshot = getCurrentDbClientSnapshot();
        if (current().client !== snapshot?.client || snapshot.userId !== getActiveDataOwnerPushStamp().dataOwnerId) throw Error('Import database changed');
      }
      type Executor = typeof import('../../../desktop/src/main/session-import/executor.js');
      type Scan = typeof import('../../../desktop/src/main/session-import/scan.js');
      function run<T>(task: (executor: Executor, scan: Scan) => T | Promise<T>, destination?: string) {
        const accepted = Promise.withResolvers<T>();
        const work = execute(() => importResources.run(resourceRoot, async () => {
          const active = current();
          const { client } = active;
          const jobs = new Set<Promise<unknown>>();
          function track<V>(job: Promise<V>) {
            jobs.add(job);
            void job.then(() => jobs.delete(job), () => jobs.delete(job));
            return job;
          }
          const pinned = destination && ports.pinImport ? ports.pin(destination) : undefined;
          await importExecution.run({ runtime: { ...runtime, startProbe: () => startHostImportProbe(probeEntry) }, client, sources,
            bindAttachment: ports.bindAttachment,
            preSend: () => { assertImportOwner(); assertProjectWrite(); pinned?.assertCurrent(); }, pathFor: projectOperationPath, track }, async () => {
            try {
              const executor = await import('../../../desktop/src/main/session-import/executor.js');
              const scan = await import('../../../desktop/src/main/session-import/scan.js');
              assertProjectWrite();
              const result = await task(executor, scan);
              active.assertReply();
              accepted.resolve(result);
            } finally {
              while (jobs.size) await Promise.allSettled([...jobs]);
              pinned?.close();
            }
          });
        }));
        void work.catch(accepted.reject);
        return accepted.promise;
      }
      return {
        scan: (force = false) => run(async (executor, scan) => { await executor.recoverInterruptedImports(); return scan.scanImportSources(force); }),
        start: (keys: string[]) => run(executor => executor.startImport(keys)),
        status: (id?: string) => execute(async () => {
          const executor = await import('../../../desktop/src/main/session-import/executor.js');
          assertImportOwner();
          const active = id ? executor.importJob(id) : executor.latestImportJob();
          if (active || (id && executor.hasImportJob(id))) return active;
          return run(async e => { await e.recoverInterruptedImports(); return id ? e.importJob(id) : e.latestImportJob(); });
        }),
        cancel: (id: string) => execute(async () => {
          const executor = await import('../../../desktop/src/main/session-import/executor.js');
          assertImportOwner();
          return executor.cancelImport(id);
        }),
        listOriginal: (originals: OriginalSessionsPorts, input: { providerId: string; cwd?: string }) => execute(async () => {
          assertImportOwner();
          return (await import('../../../desktop/src/main/session-import/originalSessionsCore.js')).listOriginalSessions(originals, input);
        }),
        openOriginal: (originals: OriginalSessionsPorts, input: { providerId: string; id: string }) => run(async () =>
          (await import('../../../desktop/src/main/session-import/originalSessionsCore.js')).openOriginalSession(originals, input)),
        relocate: (id: string, dir: string) => run(executor => executor.relocateImportedSession(id, dir), dir),
      };
    },
    createStorage(broadcast: StoragePorts[1], replyOrigins?: StoragePorts[4]) {
      const background = captureOperation();
      return new DrizzleScheduleStorage(() => {
        if (scope.getStore()) return getDb();
        background.assertWrite();
        return guardedDb(background.client, background.assertWrite);
      }, broadcast, undefined, () => {
        if (scope.getStore()) assertWrite();
        else background.assertWrite();
      }, replyOrigins);
    },
    projectAutomation(deps: Omit<LoaderPorts, 'getDb' | 'runProjectMutation'>) {
      const loader = new ProjectAutomationLoader({ ...deps, getDb, runProjectMutation(directory, mutation) {
        const active = current();
        return resources.run(directory, () => runWithScheduleWriteGuard({
          assertOwner: active.assertReply, assertHold: assertWrite,
        }, () => withCommittedProjectScheduleRead(async read => {
          try {
            active.assertReply();
            projectOperationPath(directory, true);
            const result = await read(guardedDb(active.client, active.assertReply));
            active.assertReply();
            return result;
          } catch (error) {
            active.committedReadFailure = { error };
            throw error;
          }
        }, mutation)));
      } });
      return {
        pendingImports: () => execute(() => loader.listPendingImports()),
        reconcile: (...args: Parameters<typeof loader.reconcile>) => execute(() => loader.reconcile(...args)),
        removeSchedule: (...args: Parameters<typeof loader.removeSchedule>) => execute(() => loader.removeSchedule(...args)),
        upsertSchedule: (...args: Parameters<typeof loader.upsertSchedule>) => execute(() => loader.upsertSchedule(...args)),
      };
    },
    async drain() {
      retired = true;
      await Promise.all([resources.drain(), gitResources.drain(), importResources.drain()]);
      await Promise.allSettled([...pending]);
    },
  };
}
