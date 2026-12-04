import { currentLocalTrace } from '../performance-trace/otel.js';
import { captureTaskRequestPreparationObserver, captureTaskInputAcceptanceObserver, observeTaskPreparationStage, traceTaskPreparation, captureTaskToolResultObserver, dispatchTaskTrace, disposeTaskTrace, finishTaskTrace, abandonTaskTraceAttempt,
  observeTaskTraceEvent, prepareTaskTrace, providerInitiatedTaskTrace } from '../performance-trace/task-chain.js';
import type { AgentEvent, Session } from '@cindy/maker-core';
import { createChannelTurnObserver } from './channelTurnSignal';
import { isManagedSidecarProviderId } from '../../shared/localModelRuntime.js';
import { ensureManagedOllamaReadyForSession } from '../local-model-runtime/preflight.js';
import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { getSessionProvider } from '../maker-host/session-provider-store.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { verdictForModelRoute } from '../maker-host/model-route-guard-live.js';
import { describeModelRouteRejection } from '../maker-host/model-route-guard.js';
import { SilentStopTurnLeaseGate, SessionTurnLeaseTracker } from './sessionTurnLease.js';
import { prepareBotPermissionDispatch } from './botPermissionDispatch.js';

export interface InstallSessionTurnObserverDeps {
  readonly onLocalTurnTerminal?: (session: Session, generation: number, event: AgentEvent) => void;
  readonly onProviderInitiatedTurn?: (session: Session, generation: number) => void;
  readonly beforeLocalProviderStart?: (session: Session) => Promise<void>;
  readonly healStaleExplicitProviderRoute?: (sessionId: string, model: string, providerId: string) => Promise<boolean>;
  readonly silentStopTurnLeaseGate: Pick<
    SilentStopTurnLeaseGate,
    'supersede' | 'schedule' | 'supersedeOwnedBy'
  >;
  readonly sessionTurnLeaseTracker: Pick<
    SessionTurnLeaseTracker,
    'markTurnStarted' | 'markTurnEnded'
  >;
  readonly providerTurnLeaseId: (sessionInstanceId: string, turnGeneration: number) => string;
  readonly log: Pick<ReturnType<typeof createLogger>, 'debug'>;
}

export function installSessionTurnObserver(deps: InstallSessionTurnObserverDeps, session: Session,
  usage?: { reserve(generation: number): (dispatched: boolean) => void; dispatch(generation: number): void }) {
  let removeTraceListener: (() => void) | undefined;
  function listenDuringRecording() {
    const recording = currentLocalTrace();
    if (!recording || removeTraceListener) return;
    const remove = session.onEvent(event => observeTaskTraceEvent(session, event));
    removeTraceListener = remove;
    recording.onFinish(() => {
      if (removeTraceListener === remove) {
        removeTraceListener = undefined;
        remove();
      }
    });
  }
  let assertPermissionDispatch: (() => void) | undefined;
  const channelTurn = createChannelTurnObserver(session);
  session.setTurnLifecycleObserver({
    onPreparationStage: (generation, stage, outcome) => observeTaskPreparationStage(session, generation, stage, outcome),
    captureLocalRequestPreparationObserver: generation => captureTaskRequestPreparationObserver(session, generation),
    captureLocalInputAcceptanceObserver: generation => captureTaskInputAcceptanceObserver(session, generation),
    captureLocalToolResultObserver: generation => captureTaskToolResultObserver(session, generation),
    captureLocalProviderDiagnosticObserver: generation => {
      const recording = currentLocalTrace();
      const source = session.agentKind;
      if (!recording || session.remoteHostId || session.agentDeviceId
        || (source !== 'claude-code' && source !== 'pi')) return;
      const instanceId = session.instanceId;
      return data => {
        if (currentLocalTrace() !== recording || session.instanceId !== instanceId
          || session.getTurnGeneration() !== generation) return;
        // Build a trace-only receipt. The product event pipeline never sees it.
        observeTaskTraceEvent(session, {
          type: 'status', source, data, sessionInstanceId: instanceId, sessionTurnGeneration: generation,
        });
      };
    },
    onTurnReserved: usage?.reserve,
    onDispatching: () => {
      assertPermissionDispatch?.();
      channelTurn.onDispatching();
      usage?.dispatch(session.getTurnGeneration());
      dispatchTaskTrace(session);
    },
    beforeProviderStart: async (turnGeneration, signal) => {
      listenDuringRecording();
      prepareTaskTrace(session, turnGeneration);
      try {
        assertPermissionDispatch = undefined;
        if (session.remoteHostId) {
          await channelTurn.beforeProviderStart();
          return;
        }
        assertPermissionDispatch = await traceTaskPreparation(session, turnGeneration, 'permission', () => prepareBotPermissionDispatch(session));
        await traceTaskPreparation(session, turnGeneration, 'local_preflight', () => deps.beforeLocalProviderStart?.(session));
        // 每条本地 Session.send 都经过这一个 Main-owned 边界，包括 renderer、IM、
        // Goal、Learn、Hook 与 Scheduler。付费权限不能只挂在普通 IPC 发送事务上。
        // Agent 在另一台电脑（含 `share:` 分享来源）上运行时，所选来源在对端目录里；本机目录查不到
        // 它不代表来源失效。来源可用性只放过这一种拒绝，provider 原样保留。
        const providerOnOtherDevice = session.agentDeviceId !== null;
        // 付费门禁按**这次调用的记账主体**执行：`share:` 会话的模型请求只由分享者电脑上的 Agent
        // 用分享者的登录与供应商发出（docs/product-rules/provider-sharing.md §1、§9.2/§9.3），
        // 分享借出的就是分享者的模型额度；受邀者本机目录的 requires_payment 是受邀者自己账号的
        // 标记，裁决不到分享者的额度上，不能拿来拦记在分享者账上的请求。同账号另一台电脑仍由
        // 同一账号付费，门禁照常执行。
        const chargedToShareHost = isProviderShareAgentDeviceId(session.agentDeviceId);
        const model = session.model;
        // 插件引擎(ACP)用它自己的模型与凭证,不是 Cindy 目录里的路由:没有付费 / 来源裁决可做
        // (docs/plans/acp-plugin-bridge.md,与建任务时 admitLocalRoute 跳过同口径)。
        const routeAgentKind = session.agentKind;
        if (model && routeAgentKind !== 'acp') {
          const checkRoute = () => traceTaskPreparation(session, turnGeneration, 'model_route', () => verdictForModelRoute(
            routeAgentKind,
            model,
            getSessionProvider(session.id),
          ));
          let verdict = await checkRoute();
          // 陈旧内置 provider 绑定（如 minimax + hy4-flash-free）会让 Pi 在下一轮发送时
          // 直接拒绝。 Session.send 已进入内部，必须在同一个门禁里安全写回可用来源。
          if (
            !chargedToShareHost
            && !providerOnOtherDevice
            && verdict.kind === 'reroute'
            && verdict.reason === 'stale-explicit-provider'
          ) {
            const healed = await deps.healStaleExplicitProviderRoute?.(session.id, model, verdict.providerId) ?? false;
            verdict = healed
              ? await checkRoute()
              : { kind: 'reject', reason: 'explicit-source-unavailable' };
          }
          // beforeProviderStart 已经进入 Session 内部，无法再安全重建跨凭证形态的
          // runtime。付费 reroute 不能当作 pass，否则 null-provider 仍会落到已锁定
          // 的 XD 默认来源。普通停用/能力/独占 reroute 属于既有 best-effort 轴，
          // 运行中会话按 model-route-guard 契约不在这里打断。
          if (
            !chargedToShareHost
            && verdict.kind === 'reroute'
            && verdict.reason === 'payment-required'
          ) {
            throwIpcError(
              'INVALID_PARAMS',
              `model "${model}" must switch to provider "${verdict.providerId}" before sending`,
            );
          }
          if (
            !chargedToShareHost
            && verdict.kind === 'reject'
            && verdict.reason === 'payment-required'
          ) {
            throwIpcError('PERMISSION_DENIED', `model "${model}" requires paid access`);
          }
          if (
            !chargedToShareHost
            && verdict.kind === 'reject'
            && verdict.reason === 'upstream-application-required'
          ) {
            throwIpcError(
              'PERMISSION_DENIED',
              describeModelRouteRejection(verdict.reason, model, getSessionProvider(session.id)),
            );
          }
          if (
            verdict.kind === 'reject'
            && verdict.reason === 'explicit-source-unavailable'
            && !providerOnOtherDevice
          ) {
            throwIpcError('INVALID_PARAMS', describeModelRouteRejection('explicit-source-unavailable', model, getSessionProvider(session.id)));
          }
        }
        // 既有任务在手动停止托管 sidecar（llama.cpp / Ollama）后也要恢复服务。
        // 复用公共发送边界，IM/Goal/Scheduler 与 renderer 拿到同一行为；新会话已由
        // create-session 的 admitLocalRoute 做同一次就绪探测。托管 sidecar 是每台电脑
        // 一份的本机服务，Agent 在另一台电脑上运行时不代远端启动（见上方注释）。
        const providerId = getSessionProvider(session.id);
        if (
          !providerOnOtherDevice
          && providerId !== null
          && isManagedSidecarProviderId(providerId)
        ) {
          await traceTaskPreparation(session, turnGeneration, 'sidecar', () => ensureManagedOllamaReadyForSession({ providerId, onlyIfStopped: true, signal }));
        }
        signal?.throwIfAborted();
        deps.silentStopTurnLeaseGate.supersede(session.id);
        // Keep Review's exact-instance liveness listener lazy. PID-only turn
        // leases remain fail-closed until this process actually starts Review.
        await traceTaskPreparation(session, turnGeneration, 'lease', () => deps.sessionTurnLeaseTracker.markTurnStarted(
          session.id,
          deps.providerTurnLeaseId(session.instanceId, turnGeneration),
        ));
        await traceTaskPreparation(session, turnGeneration, 'channel', () => channelTurn.beforeProviderStart());
      } catch (error) {
        abandonTaskTraceAttempt(session, turnGeneration);
        throw error;
      }
    },
    onUndispatched: async (turnGeneration) => {
      abandonTaskTraceAttempt(session, turnGeneration);
      await channelTurn.onUndispatched();
      if (session.remoteHostId) return;
      await deps.sessionTurnLeaseTracker.markTurnEnded(
        session.id,
        deps.providerTurnLeaseId(session.instanceId, turnGeneration),
      );
    },
    onProviderInitiatedTurn: (generation) => {
      listenDuringRecording();
      providerInitiatedTaskTrace(session, generation);
      deps.onProviderInitiatedTurn?.(session, generation);
      // Harness wake-ups (Claude Code background task notifications) skip beforeProviderStart.
      // IM relay decides synchronously inside this call, before the first event fans out.
      channelTurn.onProviderInitiatedTurn();
    },
    onTerminal: ({ turnGeneration, event, isCurrentGeneration }) => {
      finishTaskTrace(session, turnGeneration, event);
      if (session.remoteHostId) return;
      if (isCurrentGeneration && !session.agentDeviceId) deps.onLocalTurnTerminal?.(session, turnGeneration, event);
      const turnLeaseId = deps.providerTurnLeaseId(session.instanceId, turnGeneration);
      const isSilentStop =
        event.type === 'done' &&
        (event.data as { silentStop?: unknown } | null | undefined)?.silentStop === true;
      if (isSilentStop && isCurrentGeneration) {
        // The provider turn ended, but the product turn remains occupied while
        // the bounded auto-resume decision runs. Its exact lease is either
        // replaced by the next provider generation or released by settle.
        const scheduled = deps.silentStopTurnLeaseGate.schedule(session.id, event, turnLeaseId);
        if (scheduled) session.claimHostTurnContinuation(turnGeneration);
        if (!scheduled) {
          deps.log.debug('ignored duplicate silent-stop terminal for the current turn', {
            sessionId: session.id,
            turnLeaseId,
          });
        }
        return;
      }
      if (isCurrentGeneration) deps.silentStopTurnLeaseGate.supersede(session.id);
      void deps.sessionTurnLeaseTracker.markTurnEnded(session.id, turnLeaseId);
    },
  });
  return () => {
    removeTraceListener?.();
    removeTraceListener = undefined;
    disposeTaskTrace(session);
    session.setTurnLifecycleObserver(null);
    deps.silentStopTurnLeaseGate.supersedeOwnedBy(session.id, `${session.instanceId}:`);
    void deps.sessionTurnLeaseTracker.markTurnEnded(session.id);
  };
}
