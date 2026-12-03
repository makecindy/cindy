import type { CindyGhostsMcpDeps } from 'cindy-tools';
import {
  GHOST_CONTROL_POINTS,
  ghostTaskEventApproved,
  runtimePluginDefaultTargets,
  type GhostControlPointData,
  type GhostDidEventData,
  type GhostDidEventName,
  type GhostRuntimeControlPointResult,
  type GhostSubscribeTopic,
  type GhostToolPointData,
  type InstalledGhost,
} from '../../shared/ghost.js';
import { installedGhostPhysicalRelId, installedGhostStoragePart, isValidPluginStoragePart } from '../../shared/pluginIdentity.js';
import { assertRuntimeRequestShape, isRuntimePluginPoint, withRuntimePluginDefaults, type RuntimePluginSettings } from '../../shared/pluginRuntime.js';
import type { GhostManager } from './GhostManager.js';
import type { GhostInstallReceipt } from './ghostInstallReceipt.js';
import { createRuntimePluginControl, RuntimePluginControlError } from './runtimeControl.js';
import { GhostSubscriptionGateway } from './subscriptionGateway.js';
import { createPluginToolLifecycle } from './toolLifecycleControl.js';

type Request = Parameters<NonNullable<CindyGhostsMcpDeps['forgeSimulate']>>[0];
type Scenario = Request['scenario'];
type EventScenario = Extract<Scenario, { kind: 'event' }>;
type ControlScenario = Extract<Scenario, { kind: 'control-point' }>;
type Sources = Pick<GhostManager, 'findInstalledInstance' | 'readInstanceForContent'> & {
  readApprovedInstallReceipt(id: string, revision: string): Pick<GhostInstallReceipt, 'id' | 'revision' | 'namespace' | 'packageSha256' | 'installOrigin'> | null;
};

/** Only the current owner's exact, verified Forge installation is eligible. */
export function readForgeSimulationInstall(sources: Sources, instanceId: string): InstalledGhost | null {
  if (!isValidPluginStoragePart(instanceId)) return null;
  const ghost = sources.findInstalledInstance(instanceId);
  if (!ghost || installedGhostStoragePart(ghost) !== instanceId || ghost.builtin ||
      ghost.namespaceState !== 'confirmed' || ghost.namespace === undefined || ghost.approval.state !== 'approved') return null;
  const record = sources.readInstanceForContent(installedGhostPhysicalRelId(ghost));
  if (!record?.active || record.instanceKey !== instanceId || record.ghostId !== ghost.manifest.id ||
      record.namespaceState !== 'confirmed' || record.namespace !== ghost.namespace ||
      record.source !== 'agent-forge' || record.receiptRevision !== ghost.approval.revision || !record.packageSha256) return null;
  const receipt = sources.readApprovedInstallReceipt(instanceId, ghost.approval.revision);
  return receipt?.installOrigin === 'agent-forge' && receipt.id === record.ghostId &&
    receipt.revision === record.receiptRevision && receipt.namespace === record.namespace &&
    receipt.packageSha256 === record.packageSha256 ? ghost : null;
}

const sessionId = 'forge-example-task';
const topics: Record<GhostDidEventName, GhostSubscribeTopic> = {
  'did-turn-start': 'turn',
  'did-turn-end': 'turn',
  'did-session-created': 'session',
  'did-session-archived': 'session',
  'did-session-switched': 'session',
  'did-thinking-start': 'activity',
  'did-thinking-end': 'activity',
  'did-approval-start': 'activity',
  'did-approval-end': 'activity',
  'did-user-input-start': 'activity',
  'did-user-input-end': 'activity',
  'did-message-created': 'message',
  'did-task-state-changed': 'task-state',
  'did-tool-execution': 'tool-execution',
  'did-native-recovery': 'native-recovery',
};

function eventData(scenario: EventScenario): GhostDidEventData {
  switch (scenario.name) {
    case 'did-message-created':
      return { sessionId, messageId: 'forge-example-message', createdAt: '2026-01-01T00:00:00.000Z', ...scenario.data };
    case 'did-thinking-start':
    case 'did-thinking-end':
      return { sessionId, blockId: 'forge-example-block' };
    case 'did-approval-start':
    case 'did-approval-end':
    case 'did-user-input-start':
    case 'did-user-input-end':
      return { sessionId, requestId: 'forge-example-request' };
    default:
      return { ...scenario.data, sessionId };
  }
}

function controlData(scenario: ControlScenario): GhostControlPointData {
  switch (scenario.name) {
    case 'will-schedule-run': {
      const executionMode = scenario.data.executionMode ?? 'agent';
      return {
        scheduleId: 'forge-example-schedule', runId: 'forge-example-run', firedAt: 0,
        name: scenario.data.name ?? 'Forge sample', executionMode, trigger: scenario.data.trigger ?? 'manual',
        prompt: executionMode === 'script' ? '' : scenario.data.prompt,
      };
    }
    case 'will-start-task':
      return scenario.data;
    case 'will-tool-call':
    case 'did-tool-result':
      return { ...scenario.data, sessionId, toolCallId: 'forge-example-call',
        phase: scenario.name === 'will-tool-call' ? 'call' : 'result' };
    default:
      return { ...scenario.data, sessionId };
  }
}

function authorityChanged() {
  return { ok: false, errorCode: 'SIMULATION_AUTHORITY_CHANGED', message: '账号、调用任务或目标安装已变化，请在当前账号中重新选择实例。' };
}

/** A fresh instance of the live dispatch logic backed only by an in-memory pipe. */
export async function simulateForgePlugin(
  { instanceId, scenario }: Request,
  deps: { isCurrent(): boolean; readInstall(instanceId: string): InstalledGhost | null },
  signal?: AbortSignal,
) {
  const ownerCurrent = () => !signal?.aborted && deps.isCurrent();
  if (!ownerCurrent()) return authorityChanged();
  const pinned = deps.readInstall(instanceId);
  if (!ownerCurrent()) return authorityChanged();
  if (!pinned || pinned.approval.state !== 'approved') {
    return { ok: false, errorCode: 'FORGE_INSTALL_REQUIRED', message: '请使用当前账号中由 Forge 安装的自测实例的 instanceId。' };
  }
  const revision = pinned.approval.revision;
  const currentInstall = () => {
    if (!ownerCurrent()) return null;
    const live = deps.readInstall(instanceId);
    return ownerCurrent() && live?.approval.state === 'approved' && live.approval.revision === revision
      && live.dir === pinned.dir && live.enabled === pinned.enabled ? live : null;
  };

  let running = scenario.kind === 'control-point' || scenario.runtime !== 'asleep';
  let wouldDeliver = false;
  // The replay never acts on its snapshot. Check the live installation at the
  // simulated pipe and again before releasing the answer, rather than doing
  // repeated filesystem projections inside the gateway's synchronous routing.
  const snapshot = () => ownerCurrent() ? pinned : null;
  const gateway = new GhostSubscriptionGateway({
    listGhosts: () => snapshot() ? [pinned] : [],
    findGhostForDelivery: id => id === instanceId ? snapshot() : null,
    isRunning: id => id === instanceId && running,
    isRunningInstall: ghost => running && installedGhostStoragePart(ghost) === instanceId,
    wake: async () => { running = true; },
    sendToGhost(id, envelope) {
      if (id !== instanceId || !currentInstall()?.enabled) throw new Error('Simulation target changed');
      wouldDeliver = true;
      if (scenario.kind === 'control-point' && 'hookId' in envelope && scenario.reply !== 'timeout') {
        gateway.handleVerdict(id, { ...scenario.reply, type: 'event-verdict', hookId: envelope.hookId });
      }
    },
    now: Date.now,
    ownerScope: { capture: () => undefined, isCurrent: ownerCurrent, isStable: ownerCurrent },
  });

  if (scenario.kind === 'event') {
    const topic = topics[scenario.name];
    if (pinned.enabled && ghostTaskEventApproved(pinned, topic)) {
      gateway.publishIndexed([pinned], topic, scenario.name, eventData(scenario));
      // A hypothetical cold or deferred delivery flushes on the simulated wake's microtask.
      await Promise.resolve();
    }
    return currentInstall() ? { ok: true, wouldDeliver, resultType: 'none' } : authorityChanged();
  }

  const point = scenario.name;
  const spec = GHOST_CONTROL_POINTS[point];
  const onFailure = scenario.onFailure ?? spec.defaultOnFailure;
  if (!(spec.failureActions as readonly string[]).includes(onFailure) ||
      (scenario.selection === 'default' && (!isRuntimePluginPoint(point) || scenario.onFailure !== undefined))) {
    return { ok: false, errorCode: 'INVALID_SIMULATION', message: '此控制点不支持所选的失败处理或选择方式。' };
  }
  const data = controlData(scenario);
  const target = { pluginId: instanceId, onFailure };
  const timedOut = () => wouldDeliver && scenario.reply === 'timeout';
  const timeout = (ms?: number) => scenario.reply === 'timeout' ? 1 : ms;
  let resultType: GhostRuntimeControlPointResult['action'] | 'none' | 'ask' | 'deny' = 'none';
  let failure = false;
  if (!isRuntimePluginPoint(point)) {
    if (scenario.selection !== 'none') {
      const result = await gateway.screenControlPoint(point, data, target, timeout());
      resultType = result.action;
      failure = 'failure' in result && result.failure;
    }
  } else {
    const selected: RuntimePluginSettings = scenario.selection === undefined || scenario.selection === 'task'
      ? { [point]: [target] } : {};
    const settings = scenario.selection === 'default'
      ? withRuntimePluginDefaults(selected, runtimePluginDefaultTargets([pinned], installedGhostStoragePart)) : selected;
    const toolPoint = point === 'will-tool-call' || point === 'did-tool-result';
    const control = createRuntimePluginControl({
      readSettings: () => settings,
      readTaskSettings: () => selected,
      captureOwner: () => ownerCurrent,
      screen: async (name, input, selection, ms) => {
        const answer = await gateway.screenControlPoint(name, input, selection, timeout(ms));
        if (!toolPoint && 'failure' in answer && answer.failure) failure = true;
        return answer;
      },
    });
    if (toolPoint) {
      if (settings?.[point]?.length) {
        try {
          const tools = createPluginToolLifecycle({
            readSettings: () => settings,
            control: () => control,
            onVerdictFailure: () => { failure = true; },
          });
          const result = await tools.run(sessionId, data as GhostToolPointData, signal);
          resultType = result.degraded ? 'skip-optimization' : result.decision ??
            (Object.keys(result).length > 0 ? 'tool' : 'allow');
          failure ||= result.degraded === true || timedOut();
        } catch (error) {
          if (!(error instanceof RuntimePluginControlError)) throw error;
          resultType = error.action;
          failure = error.failure;
        }
      }
    } else try {
      const result = control.run(point, sessionId, async () => data, async (answer, input, assertCurrent) => {
        if (answer.action === 'transform' && 'request' in input && input.request) {
          assertRuntimeRequestShape(input.request, answer.request);
        }
        assertCurrent();
        resultType = answer.action;
      }, signal, undefined, point === 'will-model-request' ? control.requestBudget() : undefined,
      { taskSelectionOnly: 'phase' in data && data.phase === 'select' });
      if (result) {
        resultType = 'allow';
        await result;
      }
    } catch (error) {
      if (!(error instanceof RuntimePluginControlError)) throw error;
      resultType = error.action;
      failure = error.failure;
    }
  }
  if (!currentInstall()) return authorityChanged();
  return {
    ok: true, wouldDeliver, resultType, failure, timedOut: timedOut(),
    ...(resultType === 'route' ? { requiresHostValidation: true } : {}),
  };
}
