import { isTerminalAgentErrorEvent, type AgentEvent, type Maker } from '@cindy/maker-core';
import type { XdtHelperMcpDeps } from '@cindy/mcps';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { LearnController, LearnError } from '../../../desktop/src/main/learn-host/controllerCore.js';
import { createLearnOperations } from '../../../desktop/src/main/learn-host/operationsCore.js';
import { bindLearnInvocationGrantConsumer } from '../../../desktop/src/main/learn-host/invocationGrant.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { getSkillInstallLockOwner, tryAcquireSkillInstallLock } from '../../../desktop/src/main/skillhub/installLock.js';
import { acquireSharedSkillMutationLease } from '../../../desktop/src/main/skillhub/sharedMutationLease.js';
import { createHostLearnApply } from '../skills/learn-apply.js';
import type { LearnCall } from '../assembly/learn.js';
import { createHostLearnStorage, type HostLearnStorageDeps } from './learn-storage.js';
import { createHostLearnTurnDriver } from './learn-turn.js';
import { createLearnPorts, type LearnPorts } from './learn-ports.js';

type AuthorizeSkillLearningCallback = NonNullable<XdtHelperMcpDeps['authorizeSkillLearning']>;
type StartSkillLearningCallback = NonNullable<XdtHelperMcpDeps['skillLearning']>;
type Scope = ReturnType<ReturnType<typeof createHostLearnStorage>['writer']>;
type Active = {
  scope: Scope;
  controller: LearnController;
  startup: Promise<unknown>;
  off(): void;
  starting: boolean;
};

type Retirement = {
  previous: Active;
  attempt?: 'initial' | 'retry';
  retryAfterInitial: boolean;
};

export interface HostLearnRuntimeDeps extends HostLearnStorageDeps {
  log: HostLearnStorageDeps['log'] & { error(...args: unknown[]): void };
  input: Parameters<typeof createHostLearnTurnDriver>[0] & { profileRouteStartupSignal(): AbortSignal };
  maker(): Maker | null;
  isEnabled(): boolean;
  isReady(): boolean;
  ports: LearnPorts;
  publish: (payload: import('../../../desktop/src/shared/learnTypes.js').LearnEventPayload, owner: LearnCall['owner']) => void;
}

export function createHostLearnRuntime(deps: HostLearnRuntimeDeps) {
  const storage = createHostLearnStorage(deps);
  let active: Active | undefined;
  const retiring = new Map<string, Retirement>();
  let deferredOwner: LearnCall['owner'] | undefined;

  function drain(retirement: Retirement, attempt: NonNullable<Retirement['attempt']>) {
    if (retirement.attempt) {
      if (retirement.attempt === 'initial' && attempt === 'retry') retirement.retryAfterInitial = true;
      return;
    }
    retirement.attempt = attempt;
    const { previous } = retirement;
    void previous.controller.dispose({ persist: false }).then(() => {
      retiring.delete(previous.scope.ownerId);
      const owner = deferredOwner;
      if (!owner || previous.scope.ownerId !== owner.dataOwnerId) return;
      deferredOwner = undefined;
      if (canRecover(owner)) void recoverWriter(owner);
    }, () => {
      retirement.attempt = undefined;
      deps.log.warn('Learn runtime retirement did not complete cleanly');
      if (retirement.retryAfterInitial) {
        retirement.retryAfterInitial = false;
        drain(retirement, 'retry');
      }
    });
  }

  function revisionRetirement(owner: LearnCall['owner'], sessionId: string) {
    const retirement = owner.dataOwnerId ? retiring.get(owner.dataOwnerId) : undefined;
    if (retirement?.previous.controller.isRevisionRetiring(sessionId)) return retirement;
  }

  function retryIsolated(owner: LearnCall['owner'], retirement: Retirement): never {
    if (canRecover(owner)) {
      deferredOwner = owner;
      if (!retirement.attempt) drain(retirement, 'retry');
    }
    throwIpcError('PRECONDITION_FAILED', 'Previous Learn work has not drained; retry shortly');
  }

  async function retire() {
    storage.retire();
    deferredOwner = undefined;
    if (!active) return;
    const previous = active;
    active = undefined;
    previous.off();
    const retirement = { previous, retryAfterInitial: false };
    retiring.set(previous.scope.ownerId, retirement);
    drain(retirement, 'initial');
  }

  async function writer(owner: LearnCall['owner'], signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (deps.isOwnerBoundaryPending() || !matchesHostIpcOwnerStamp(owner, deps.readOwnerStamp())) {
      throwIpcError('OWNER_CHANGED', 'Active Learn account changed');
    }
    const maker = deps.maker();
    if (!maker || !deps.isReady()) throwIpcError('PRECONDITION_FAILED', 'Learn runtime is not ready');
    if (active && !active.scope.isCurrentWriter(owner)) void retire();
    const retirement = owner.dataOwnerId ? retiring.get(owner.dataOwnerId) : undefined;
    if (retirement) retryIsolated(owner, retirement);
    const scope = storage.writer(owner);
    signal?.throwIfAborted();
    scope.assertWrite();
    if (!active) {
      const ports = createLearnPorts(deps.ports, maker, scope, deps.input.profileRouteStartupSignal(), deps.log);
      const controller = new LearnController({
        ...ports,
        isTerminalErrorEvent: event => isTerminalAgentErrorEvent(event as AgentEvent),
        store: scope.store,
        applyProposal: createHostLearnApply(scope, scope.ownerId),
        getCurrentDataOwnerId: () => scope.ownerId,
        broadcast(payload) {
          if (!scope.isCurrentWriter(owner)) return;
          scope.assertWrite();
          deps.publish(payload, owner);
        },
      }, {
        tryAcquire: name => { scope.assertWrite(); return tryAcquireSkillInstallLock(name, 'learn-apply'); },
        getOwner: getSkillInstallLockOwner,
        acquireShared: (name, assertAuthorized) => acquireSharedSkillMutationLease([name], undefined, {
          beforeAttempt: () => { scope.assertWrite(); assertAuthorized?.(); },
          beforeSettlement: scope.assertWrite,
        }),
      }, createHostLearnTurnDriver(deps.input, scope.assertWrite));
      const started: Active = {
        scope, controller, starting: false,
        startup: Promise.resolve(deps.ports.recoverInstalls(owner)).then(() => {
          scope.assertWrite();
          return controller.resume();
        }).then(keep => scope.staging.sweepOrphans(keep)),
        off: maker.on(event => { if (event.type === 'session:created') controller.notifySessionAlive(event.session); }),
      };
      active = started;
      void started.startup.catch(() => {
        if (active === started) retire();
      });
    }
    const current = active;
    await current.startup;
    signal?.throwIfAborted();
    scope.assertWrite();
    return current;
  }

  function operations({ owner, signal, assertCallerAuthorized }: LearnCall) {
    return createLearnOperations({
      isEnabled: deps.isEnabled,
      getController: async () => {
        assertCallerAuthorized?.();
        const current = await writer(owner, signal);
        assertCallerAuthorized?.();
        const assertMutationAuthorized = () => {
          signal.throwIfAborted();
          current.scope.assertWrite();
          assertCallerAuthorized?.();
        };
        const finishMutation = async (mutate: (onCommit: () => void) => Promise<void>) => {
          let committed = false;
          try { await mutate(() => { committed = true; }); }
          catch (error) {
            if (!committed) throw error;
            deps.log.warn('Learn mutation committed; cleanup is pending');
            if (active === current) retire();
            current.scope.assertRead();
          }
        };
        return {
          startLearn: request => start(current, request, () => {
            signal.throwIfAborted();
            assertCallerAuthorized?.();
          }),
          listRuns: () => current.controller.listRuns(),
          getProposalDiff: id => current.controller.getProposalDiff(id, assertCallerAuthorized),
          apply: async id => {
            const holdGeneration = deps.profileHoldGeneration();
            let committed: Awaited<ReturnType<LearnController['apply']>> | undefined;
            try {
              return await current.controller.apply(id, assertCallerAuthorized, result => { committed = result; });
            } catch (error) {
              if (!committed || !isIpcError(error) || error.code !== 'PRECONDITION_FAILED'
                || deps.profileHoldGeneration() === holdGeneration) throw error;
              current.scope.assertRead();
              return committed;
            }
          },
          discard: id => finishMutation(onCommit => current.controller.discard(id, assertMutationAuthorized, onCommit)),
          cancel: id => finishMutation(onCommit => current.controller.cancel(id, assertMutationAuthorized, onCommit)),
        };
      },
      readRuns: () => deps.isReady() ? storage.list(owner) : Promise.resolve({ runs: [], ready: false }),
      preserveError: isIpcError,
      warn: () => deps.log.warn('Learn history is not ready'),
    });
  }

  async function start(current: Active, request: Parameters<LearnController['startLearn']>[0], beforeAccept: () => void) {
    const check = () => {
      current.scope.assertWrite();
      if (!deps.isEnabled()) throwIpcError('PERMISSION_DENIED', 'Cindy Learn is disabled in Local Skills.');
      beforeAccept();
    };
    check();
    if (current.starting) throwIpcError('LEARN_BUSY', 'A Learn run is being accepted');
    current.starting = true;
    try { return await current.controller.startLearn(request, check); }
    finally { current.starting = false; }
  }

  type Authorization = { instance: string; current: Active };
  const receipts = new WeakMap<Parameters<AuthorizeSkillLearningCallback>[0], Authorization>();
  const currentInstance = (id: string, instance: string) => deps.maker()?.getSession(id)?.instanceId === instance;
  const disabled = { ok: false, errorCode: 'SKILL_DISABLED', message: 'Cindy Learn is disabled in Local Skills.' } as const;
  const unauthorized = { ok: false, errorCode: 'USER_REQUEST_REQUIRED', message: 'Learn is not authorized for this task instance.' } as const;
  const toolFailure = (error: unknown) => ({
    ok: false as const,
    errorCode: isIpcError(error) || error instanceof LearnError ? error.code : 'INTERNAL',
    message: isIpcError(error) || error instanceof LearnError ? error.message : 'Failed to start Cindy Learn.',
  });
  const authorizeSkillLearning: AuthorizeSkillLearningCallback = async (request, context) => {
    const instance = context.sessionInstanceId;
    if (!instance || !currentInstance(request.callerSessionId, instance)) return unauthorized;
    try {
      const current = await writer(deps.readOwnerStamp());
      const { scope } = current;
      if (!deps.isEnabled()) return disabled;
      const assertCurrent = () => {
        scope.assertWrite();
        if (!currentInstance(request.callerSessionId, instance)) {
          throwIpcError('PRECONDITION_FAILED', 'The Learn task instance changed');
        }
      };
      const result = await bindLearnInvocationGrantConsumer(scope.database.client, assertCurrent)(request, instance);
      if (!result.ok) return result;
      assertCurrent();
      receipts.set(request, { current, instance });
      return { ok: true, sessionInstanceId: instance };
    } catch (error) {
      return toolFailure(error);
    }
  };
  const skillLearning: StartSkillLearningCallback = async (request, authorization) => {
    const receipt = receipts.get(request);
    receipts.delete(request);
    if (!receipt || receipt.instance !== authorization.sessionInstanceId
      || !currentInstance(request.callerSessionId, receipt.instance)) return unauthorized;
    try {
      receipt.current.scope.assertWrite();
      if (!deps.isEnabled()) return disabled;
      const { callerSessionId, ...input } = request;
      return { ok: true, ...await start(receipt.current, { ...input, originSessionId: callerSessionId }, () => {
        if (!currentInstance(callerSessionId, receipt.instance)) {
          throwIpcError('PRECONDITION_FAILED', 'The Learn task instance changed');
        }
      }) };
    } catch (error) {
      return toolFailure(error);
    }
  };

  function canRecover(owner: LearnCall['owner']) {
    return deps.isReady() && !deps.isOwnerBoundaryPending() && matchesHostIpcOwnerStamp(owner, deps.readOwnerStamp());
  }

  function recoverWriter(owner: LearnCall['owner']) {
    return writer(owner).then(() => undefined, error => {
      if (matchesHostIpcOwnerStamp(owner, deps.readOwnerStamp()) && !isIpcError(error)) {
        deps.log.warn('Learn recovery is pending');
      }
    });
  }

  return {
    operations, retire,
    tools: { authorizeSkillLearning, skillLearning },
    isRevisionIsolated: (sessionId: string) => !!revisionRetirement(deps.readOwnerStamp(), sessionId),
    captureRevisionInput(sessionId: string) {
      const isolated = revisionRetirement(deps.readOwnerStamp(), sessionId);
      const current = active;
      const session = current?.controller.revisionSession(sessionId);
      return (target?: object) => {
        const owner = deps.readOwnerStamp();
        const retirement = revisionRetirement(owner, sessionId);
        if (retirement) retryIsolated(owner, retirement);
        if (isolated || (session && (active !== current || !current?.scope.isCurrentWriter(owner)
          || current.controller.revisionSession(sessionId) !== session || (target !== undefined && target !== session)))) {
          throwIpcError('PRECONDITION_FAILED', 'The Learn revision session changed; retry shortly');
        }
      };
    },
    recover() {
      const owner = deps.readOwnerStamp();
      if (!canRecover(owner)) return;
      if (active && !active.scope.isCurrentWriter(owner)) void retire();
      const isolated = !!owner.dataOwnerId && retiring.has(owner.dataOwnerId);
      deferredOwner = isolated ? owner : undefined;
      for (const retirement of retiring.values()) drain(retirement, 'retry');
      if (!isolated) return recoverWriter(owner);
    },
  };
}
