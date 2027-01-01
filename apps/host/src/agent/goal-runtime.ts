import { noteUserTokenRequest } from '../../../desktop/src/main/maker-host/tokenRefreshBackoff.js';
import { createSessionGoalControls } from '../../../desktop/src/main/maker-ipc/sessionGoalControlCore.js';
import { captureSessionControlLease, type SessionControlAdmission } from './session-control-admission.js';
import { OFF_SLEEP_WORK_GATE } from '../../../desktop/src/main/sleepAware.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createOverrideSettingsFile } from '../../../desktop/src/main/maker-host/override-settings-file.js';
import { DEFAULT_GOAL_SETTINGS, normalizeGoalSettings } from '../../../desktop/src/main/goal-host/settings.js';
import { eq } from 'drizzle-orm';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { GoalController, toPayload } from '../../../desktop/src/main/goal-host/controller.js';
import { onUiSessionIntervention } from '../../../desktop/src/main/maker-ipc/uiContinuationSignal.js';
import { GoalStorage, type GoalDrizzleDb } from '../../../desktop/src/main/goal-host/storage.js';
import { writeGoalEdit } from '../../../desktop/src/main/goal-host/writeGoalEdit.js';
import { assertTaskAcceptsInput } from '../../../desktop/src/main/task-migration/moveFence.js';
import type {
  GoalControllerDeps, GoalLimits, GoalStatusUpdate, SessionLike, SetGoalInput,
} from '../../../desktop/src/main/goal-host/types.js';
import type { CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { holdError, type ProfileHold } from './profile-hold.js';
import type { createHostMessageStore } from '../message-store.js';

export async function goalOwnsAutomaticRecovery(db: () => GoalDrizzleDb, sessionId: string): Promise<boolean> {
  const state = await new GoalStorage(db).get(sessionId);
  return state?.status === 'active' || state?.status === 'usageLimited';
}

export function createHostGoalSettingsFile(profileDir: string, log: GoalControllerDeps['logger']) {
  return createOverrideSettingsFile({
    filePath: () => path.join(profileDir, 'goal-settings.json'),
    defaults: DEFAULT_GOAL_SETTINGS,
    normalize: normalizeGoalSettings,
    log,
    label: 'goal',
  });
}

export function createHostGoalDefaults(profileDir: string, log: GoalControllerDeps['logger']) {
  const store = createHostGoalSettingsFile(profileDir, log);
  return () => {
    store.invalidateIfChanged();
    return store.read();
  };
}

export const HOST_GOAL_CALLER_NOTES = {
  caller: '手机发来的目标操作带着自己的授权检查。第一次写库前和每次启动任务前都再查一次：手机在等待途中被取消授权，就不写、也不启动。'
    + '写过第一笔之后，后面的写入只是把这次操作记完整，不再查手机授权；操作结束后目标由 Host 自己继续，也不再受那部手机影响。',
  settled: '暂停和清除一开始就会停掉目标的计时和监听，所以先等目标手头的保存做完、再查一次手机授权，然后才动它。'
    + '否则等到一半被拒绝时，界面还显示进行中，目标实际已经不会再动。',
} as const;

type Dispatch = Parameters<NonNullable<GoalControllerDeps['withGoalTurn']>>[2];

interface GoalInput {
  profileHoldGeneration(): number;
  profileHoldReason(): ProfileHold | null;
  isTurnRunning(id: string): boolean;
  stop(id: string, options?: undefined, lifecycle?: undefined, check?: () => void): Promise<unknown>;
  goalInputBlocked(id: string): boolean;
  schedulerQueue(): { ensureQueueRestored(id: string): Promise<boolean> };
  restoreSession(id: string, check: () => void): Promise<SessionLike | undefined>;
  withGoalTurn(id: string, signal: AbortSignal, check: () => void, dispatch: Dispatch): ReturnType<Dispatch>;
}

export function createHostGoalRuntime(deps: {
  input: GoalInput;
  admission?: SessionControlAdmission;
  assertStandaloneWrite?(): void;
  getOwner(): CurrentDbClientSnapshot | null;
  ownerStamp(): HostIpcOwnerStamp;
  isReady(): boolean;
  getSession(id: string): SessionLike | undefined;
  pendingHandoff: NonNullable<GoalControllerDeps['pendingHandoff']>;
  getDefaults(): GoalLimits;
  publish(update: GoalStatusUpdate, owner: HostIpcOwnerStamp): void;
  insertMessage: ReturnType<typeof createHostMessageStore>;
  logger: GoalControllerDeps['logger'];
}) {
  const { input } = deps;
  let current: ReturnType<typeof createScope> | undefined;
  const callers = new AsyncLocalStorage<{ check(): void; saved: boolean; ended: boolean }>();

  async function asCaller<T>(check: (() => void) | undefined, work: () => Promise<T>): Promise<T> {
    if (!check) return work();
    const call = { check, saved: false, ended: false };
    try {
      return await callers.run(call, work);
    } finally {
      call.ended = true;
    }
  }

  function readOwner(ingress: HostIpcOwnerStamp) {
    const owner = deps.getOwner();
    if (!owner || !deps.isReady() || owner.userId !== ingress.dataOwnerId ||
        !matchesHostIpcOwnerStamp(ingress, deps.ownerStamp())) {
      throwIpcError('PRECONDITION_FAILED', 'Goal account is not ready');
    }
    return owner;
  }

  function createScope(owner: CurrentDbClientSnapshot, stamp: HostIpcOwnerStamp) {
    const lease = deps.admission?.current();
    const assertLease = deps.admission && captureSessionControlLease(deps.admission, lease);
    const holdGeneration = input.profileHoldGeneration();
    let retired = false;
    const assertWrite = () => {
      assertLease?.();
      deps.assertStandaloneWrite?.();
      if (retired || deps.getOwner() !== owner || !deps.isReady() ||
          !matchesHostIpcOwnerStamp(stamp, deps.ownerStamp())) {
        throwIpcError('PRECONDITION_FAILED', 'Goal account changed');
      }
      const hold = input.profileHoldReason();
      if (hold !== null) throw holdError(hold);
      if (holdGeneration !== input.profileHoldGeneration()) {
        throwIpcError('PRECONDITION_FAILED', 'Goal profile ownership changed');
      }
    };
    const assertSave = () => {
      assertWrite();
      const call = callers.getStore();
      if (!call || call.saved || call.ended) return;
      call.check();
      call.saved = true;
    };
    const captureStart = () => {
      const call = callers.getStore();
      return () => {
        assertWrite();
        if (call && !call.ended) call.check();
      };
    };
    const finish = (id: string, work: () => Promise<void>) => {
      void work().catch(error => {
        if (!retired) deps.logger.warn('Goal settlement failed', { sessionId: id, error: String(error) });
      });
    };
    const persist = async (id: string, role: 'user' | 'assistant', content: string, agentMeta: object, createdAt?: number) => {
      assertWrite();
      await deps.insertMessage(id, { role, content, clientId: randomUUID(), agentMeta, createdAt }, {
        assertCommit: assertWrite,
        deferMediaRefs: true,
        shouldBroadcast: () => !retired && deps.getOwner() === owner && deps.isReady()
          && holdGeneration === input.profileHoldGeneration() && matchesHostIpcOwnerStamp(stamp, deps.ownerStamp()),
      });
    };
    const controller = new GoalController({
      sleepGate: OFF_SLEEP_WORK_GATE,
      onIntervention: onUiSessionIntervention,
      storage: new GoalStorage(() => {
        if (retired || deps.getOwner() !== owner) throwIpcError('PRECONDITION_FAILED', 'Goal account changed');
        return owner.client.drizzle;
      }, assertSave),
      async commitEdit(edit, assertCurrent, noteCommitted) {
        const { result, history } = await writeGoalEdit(owner.client, edit, () => {
          assertWrite();
          assertCurrent();
          assertTaskAcceptsInput(edit.expected.sessionId);
        });
        noteCommitted();
        if (history && deps.getOwner() === owner && !retired) {
          await deps.insertMessage(history.sessionId, { ...history, content: result.state.objective },
            { deferMediaRefs: true }, history);
        }
        return result;
      },
      logger: deps.logger,
      getDefaults: deps.getDefaults,
      getSession: deps.getSession,
      ensureSession: (id) => input.restoreSession(id, captureStart()),
      isSessionInTurn: input.isTurnRunning,
      stopActiveGoalTurn: (id) => {
        void input.stop(id, undefined, undefined, assertWrite).catch(error => {
          deps.logger.warn('Stopping Goal turn failed', { sessionId: id, error: String(error) });
        });
      },
      isInputBlocked: input.goalInputBlocked,
      ensureInputReady: async (id) => {
        const assertStart = captureStart();
        assertStart();
        const available = await input.schedulerQueue().ensureQueueRestored(id);
        assertStart();
        return available && !input.goalInputBlocked(id);
      },
      withGoalTurn: (id, signal, dispatch) => input.withGoalTurn(id, signal, captureStart(), dispatch),
      afterTurnPersistence: (reservation, work) => {
        void reservation.settled.then(() => {
          if (!retired) finish(reservation.session.id, work);
        });
      },
      pendingHandoff: {
        peek: (id) => { assertWrite(); return deps.pendingHandoff.peek(id); },
        consume: (id) => deps.pendingHandoff.consume(id, assertWrite),
      },
      emitStatus: (update) => { assertWrite(); deps.publish(update, stamp); },
      persistUserMessage: (id, content, opts) => persist(id, 'user', content, { goalObjective: opts?.goalObjective }, opts?.createdAt),
      persistGoalCompletion: (id, goalCompletion) => persist(id, 'assistant', '', { goalCompletion }),
      persistGoalNotice: (id, goalNotice) => persist(id, 'assistant', '', { goalNotice }),
    });
    return {
      owner, stamp, holdGeneration, lease, controller, assertWrite,
      inputIdle: (id: string) => finish(id, () => controller.maybeContinueActiveGoal(id)),
      retire() {
        retired = true;
        void controller.dispose();
      },
    };
  }
  function retire() {
    current?.retire();
    current = undefined;
  }

  function scopeFor(ingress: HostIpcOwnerStamp) {
    const owner = readOwner(ingress);
    if (!current || current.owner !== owner || !matchesHostIpcOwnerStamp(current.stamp, ingress)
        || current.holdGeneration !== input.profileHoldGeneration() || current.lease !== deps.admission?.current()) {
      retire();
      current = createScope(owner, ingress);
    }
    return current;
  }

  function moveScope(check: () => void) {
    if (!deps.admission && !deps.assertStandaloneWrite) throwIpcError('PRECONDITION_FAILED', 'Session writer admission is required');
    check();
    const scope = scopeFor(deps.ownerStamp());
    scope.assertWrite();
    return scope;
  }
  async function moveStep<T>(check: () => void, work: (scope: ReturnType<typeof moveScope>) => Promise<T>) {
    const scope = moveScope(check);
    const result = await work(scope);
    scope.assertWrite();
    check();
    return result;
  }

  return {
    taskMoveBindings: {
      get: (id: string, check: () => void) => moveStep(check, scope => scope.controller.getStatus(id)),
      importMoved: (state: Parameters<GoalController['importMovedGoal']>[0], check: () => void) =>
        moveStep(check, scope => scope.controller.importMovedGoal(state)),
      settle: (id: string, decide: Parameters<GoalController['settleMovedGoal']>[1], reason: string, check: () => void) =>
        moveStep(check, scope => scope.controller.settleMovedGoal(id, state => { check(); scope.assertWrite(); return decide(state); }, reason)),
      resume: (id: string, check: () => void) => moveStep(check, async scope => {
        assertTaskAcceptsInput(id);
        await scope.controller.resumeGoal(id, { auto: true });
      }),
    },
    controls(ingress: HostIpcOwnerStamp, check?: () => void) {
      if (!deps.admission && !deps.assertStandaloneWrite) throwIpcError('PRECONDITION_FAILED', 'Session writer admission is required');
      const scope = scopeFor(ingress);
      scope.assertWrite();
      const controls = createSessionGoalControls(async () => {
        scope.assertWrite();
        return scope.controller;
      }, assertTaskAcceptsInput);
      if (!check) return controls;
      const forCaller = (run: typeof controls.clear) => async (id: unknown) => {
        await scope.controller.whenGoalSettled(id as string);
        check();
        return asCaller(check, () => run(id));
      };
      return { ...controls, clear: forCaller(controls.clear), pause: forCaller(controls.pause), resume: forCaller(controls.resume) };
    },
    async ownsAutomaticRecovery(id: string) {
      const owner = deps.getOwner();
      return owner ? goalOwnsAutomaticRecovery(() => owner.client.drizzle, id) : false;
    },
    async getStatus(id: string, ingress: HostIpcOwnerStamp) {
      const owner = readOwner(ingress);
      const state = await new GoalStorage(() => owner.client.drizzle).get(id);
      if (readOwner(ingress) !== owner) throwIpcError('PRECONDITION_FAILED', 'Goal account changed');
      const scope = current && current.owner === owner ? current : undefined;
      return state ? toPayload(state, scope?.controller.waitingSince(id) ?? null) : null;
    },
    async set(inputGoal: SetGoalInput, ingress: HostIpcOwnerStamp, signal: AbortSignal, check?: () => void) {
      const scope = scopeFor(ingress);
      const { owner } = scope;
      const row = owner.client.drizzle.select({ agentKind: sessions.agentKind })
        .from(sessions).where(eq(sessions.id, inputGoal.sessionId)).get();
      if (!row) throwIpcError('NOT_FOUND', 'Goal task does not exist');
      const agentKind = row.agentKind === 'cc' || row.agentKind == null ? 'claude-code' : row.agentKind;
      if (agentKind !== 'claude-code' && agentKind !== 'codex' && agentKind !== 'pi' && agentKind !== 'acp') {
        throwIpcError('PRECONDITION_FAILED', 'Goal task has no supported local runtime');
      }
      scope.assertWrite();
      try {
        noteUserTokenRequest();
        await asCaller(check, () => scope.controller.startGoal({ ...inputGoal, agentKind }, signal));
      } catch (error) {
        if (!signal.aborted) scope.assertWrite();
        throw error;
      }
      return { ok: true as const };
    },
    beforeStop: (id: string) => {
      const controller = current?.controller;
      if (controller?.managesGoal(id)) return controller.pauseGoal(id, 'paused: stopped by user');
    },
    inputIdle: (id: string) => current?.inputIdle(id),
    retire,
  };
}

export type HostGoalRuntime = ReturnType<typeof createHostGoalRuntime>;

export function startupResumeGoalPorts(getGoal: () => Pick<HostGoalRuntime, 'ownsAutomaticRecovery'>) {
  return { goalOwnsProbe: (id: string) => getGoal().ownsAutomaticRecovery(id) };
}
