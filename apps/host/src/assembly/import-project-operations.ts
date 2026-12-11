import { AsyncLocalStorage } from 'node:async_hooks';
import { fork } from 'node:child_process';
import type { Serializable } from 'node:child_process';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createCheckoutHandler } from '../../../desktop/src/main/worktree/checkoutHandler.js';
import { createBranchSyncHandlers, parseBranchSyncRequest } from '../../../desktop/src/main/worktree/branchSyncHandlers.js';
import { withWorktreeGitAdmission } from '../../../desktop/src/main/worktree/gitExec.js';
import { importExecution, type DirectoryPorts, type ImportRuntime } from '../../../desktop/src/main/session-import/sessionImportOwnership.js';
import { assertProjectWrite, projectOperationPath } from '../../../desktop/src/main/utils/importProjectOperationLease.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { DrizzleScheduleStorage } from '../../../desktop/src/main/scheduler-host/storage.js';
import { ProjectAutomationLoader } from '../../../desktop/src/main/scheduler-host/project-automation-loader.js';
import { createProjectOperationLease, type ProjectOperationResource } from '../../../desktop/src/main/utils/importProjectOperationLease.js';
import { guardDrizzleWriteSession } from '../agent/scheduler-call-context.js';
import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';

type LoaderPorts = ConstructorParameters<typeof ProjectAutomationLoader>[0];
type StoragePorts = ConstructorParameters<typeof DrizzleScheduleStorage>;
type Operation = { client: DbClient; assertWrite(): void };

export function createImportProjectOperations(ports: {
  profileDir: string;
  lockRoot: string;
  capture(): { lease: DomainAdmissionLease; client: DbClient };
  pin(directory: string): ProjectOperationResource;
  pinGit?(checkout: string): ProjectOperationResource;
  confirmLegacy?(sender: unknown): boolean;
}) {
  const scope = new AsyncLocalStorage<Operation>();
  const pending = new Set<Promise<unknown>>();
  let retired = false;
  function current() {
    const active = scope.getStore();
    if (!active || retired) throw new Error('Project operation unavailable');
    active.assertWrite();
    return active;
  }
  function assertWrite() { current(); assertProjectWrite(); }
  function getDb() {
    const { client } = current();
    return client.drizzleWithPreSend?.(assertWrite) ?? guardDrizzleWriteSession(client.drizzle, assertWrite);
  }
  const resources = createProjectOperationLease({ lockRoot: ports.lockRoot, capture: () => {
    const active = current();
    return () => { current(); active.assertWrite(); };
  }, pin: ports.pin });
  const gitResources = createProjectOperationLease({
    lockRoot: ports.lockRoot, capture: () => current().assertWrite,
    pin(repo) {
      if (!ports.pinGit) throw Error('Git directory binding unavailable');
      return ports.pinGit(repo);
    },
  });
  const runGit = <T>(repo: string, task: () => Promise<T>) => execute(() => gitResources.run(repo,
    () => withWorktreeGitAdmission(assertProjectWrite, task, projectOperationPath)));
  function execute<T>(work: () => Promise<T>): Promise<T> {
    if (retired) throw Error('Project operation unavailable');
    const { client, lease } = ports.capture();
    const active = { client, assertWrite: captureDomainAdmission(ports.profileDir, lease) };
    const result = scope.run(active, work);
    pending.add(result);
    void result.then(() => pending.delete(result), () => pending.delete(result));
    return result;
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
      const checkout = createCheckoutHandler({ ...deps, runOperation: runGit, captureReadAdmission() {
        if (retired) throw Error('Project operation unavailable');
        const { lease } = ports.capture();
        const checkLease = captureDomainAdmission(ports.profileDir, lease);
        return () => {
          if (retired) throw Error('Project operation unavailable');
          checkLease();
        };
      } });
      const callingOwner = new AsyncLocalStorage<string>();
      const sync = createBranchSyncHandlers({ ...deps, getCallerScope: () => callingOwner.getStore() ?? deps.getCallerScope() }).sync;
      return { checkout, sync(event: Event, input: unknown) {
        if (!deps.isDeviceLinkInvoke()) deps.assertTrustedAppRendererEvent(event);
        const req = parseBranchSyncRequest(input);
        const args = input as { operationId?: string; waitForResult?: boolean };
        if (args.operationId) return execute(() => sync(event, input));
        const accepted = Promise.withResolvers<Awaited<ReturnType<typeof sync>>>();
        const owner = deps.getCallerScope();
        if (!owner) throw Error('Git owner unavailable');
        const work = runGit(req.baseRepo, () => callingOwner.run(owner, async () => {
          let result = await sync(event, input);
          accepted.resolve(result);
          while ('pending' in result) result = await sync(event, { ...req, waitForResult: true, operationId: result.operationId });
        }));
        void work.catch(accepted.reject);
        return accepted.promise;
      } };
    },
    sessionImport(runtime: ImportRuntime & Pick<DirectoryPorts, 'scanPaths'>, probeEntry: string, resourceRoot: string,
      sources?: readonly import('../../../desktop/src/main/session-import/types.js').SourceAdapter[]) {
      const startProbe = () => {
        const child = fork(probeEntry, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
          env: { ...process.env, CINDY_SESSION_IMPORT_PROBE: '1' } });
        const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
        return Object.assign(child, { closed, postMessage: (data: Serializable) => child.send(data) });
      };
      function assertImportOwner() {
        const snapshot = getCurrentDbClientSnapshot();
        if (current().client !== snapshot?.client || snapshot.userId !== getActiveDataOwnerPushStamp().dataOwnerId) throw Error('Import database changed');
      }
      type Executor = typeof import('../../../desktop/src/main/session-import/executor.js');
      type Scan = typeof import('../../../desktop/src/main/session-import/scan.js');
      function run<T>(task: (executor: Executor, scan: Scan) => T | Promise<T>) {
        const accepted = Promise.withResolvers<T>();
        const work = execute(() => resources.run(resourceRoot, async () => {
          const { client } = current();
          const jobs = new Set<Promise<unknown>>();
          function track<V>(job: Promise<V>) {
            jobs.add(job);
            void job.then(() => jobs.delete(job), () => jobs.delete(job));
            return job;
          }
          await importExecution.run({ runtime: { ...runtime, startProbe }, client, sources,
            preSend: () => { assertImportOwner(); assertProjectWrite(); }, pathFor: projectOperationPath, track }, async () => {
            try {
              const executor = await import('../../../desktop/src/main/session-import/executor.js');
              const scan = await import('../../../desktop/src/main/session-import/scan.js');
              assertProjectWrite();
              accepted.resolve(await task(executor, scan));
            } finally {
              while (jobs.size) await Promise.allSettled([...jobs]);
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
        relocate: (id: string, dir: string) => run(executor => executor.relocateImportedSession(id, dir)),
      };
    },
    createStorage(broadcast: StoragePorts[1], replyOrigins?: StoragePorts[4]) {
      return new DrizzleScheduleStorage(getDb, broadcast, undefined, assertWrite, replyOrigins);
    },
    projectAutomation(deps: Omit<LoaderPorts, 'getDb' | 'runProjectMutation'>) {
      const loader = new ProjectAutomationLoader({ ...deps, getDb, runProjectMutation: resources.run });
      return {
        pendingImports: () => execute(() => loader.listPendingImports()),
        reconcile: (...args: Parameters<typeof loader.reconcile>) => execute(() => loader.reconcile(...args)),
        removeSchedule: (...args: Parameters<typeof loader.removeSchedule>) => execute(() => loader.removeSchedule(...args)),
        upsertSchedule: (...args: Parameters<typeof loader.upsertSchedule>) => execute(() => loader.upsertSchedule(...args)),
      };
    },
    async drain() {
      retired = true;
      await Promise.all([resources.drain(), gitResources.drain()]);
      await Promise.allSettled([...pending]);
    },
  };
}
