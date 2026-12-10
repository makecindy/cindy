import { randomUUID } from 'node:crypto';
import { REMOTE_AGENT_CHANNEL, parseRemoteAgentCaps, type InvokeResultPayload, type ProviderShareReceived } from '@cindy/device-link';
import { isProviderDisabled, remoteProviderDisableKey, type ModelDisableOverrides } from '@cindy/model-providers';
import { providerShareIdOfAgentDeviceId } from '../../shared/providerShare.js';
import type { WorkerAgentLocation } from '../maker-ipc/workerAgentLocations.js';
import { EvaluationError } from './errors.js';
import { evaluationFailure } from './ownModelFailure.js';
import { listRemoteHostedDecisions, runRemoteHostedDecision } from './remoteDecisionClient.js';
import { planTextDecisions } from './textDecisions.js';

const REMOTE_LIST_TIMEOUT_MS = 5_000;
const REMOTE_RUN_TIMEOUT_MS = 65_000;
const AGENT_DEVICE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export interface RemoteDecisionModel {
  id: string;
  provider_id: string;
  agent_device_id: string;
  device_name: string;
  name: string;
  source: 'remote';
  subscription: boolean;
  shared: boolean;
}

export interface RemoteDecisionsAccess {
  captureOwner(): () => boolean;
  listLocations(): Promise<WorkerAgentLocation[]>;
  findReceivedShare(shareId: string): ProviderShareReceived | null;
  readDisableOverrides(): ModelDisableOverrides;
  invoke(deviceId: string, channel: string, args: unknown[], options?: { preSend?: () => void }): Promise<InvokeResultPayload>;
}

let access: RemoteDecisionsAccess | undefined;

export function configureRemoteDecisionsAccess(next: RemoteDecisionsAccess | undefined): void {
  access = next;
}

function isValidAgentDeviceId(value: string): boolean {
  return AGENT_DEVICE_ID_RE.test(value) && value !== 'local';
}

export async function listRemoteDecisionModels(
  onlyAgentDeviceId?: string,
): Promise<RemoteDecisionModel[]> {
  const ports = access;
  if (!ports) return [];
  const isCurrent = ports.captureOwner();
  if (!isCurrent()) return [];
  if (onlyAgentDeviceId !== undefined && !isValidAgentDeviceId(onlyAgentDeviceId)) return [];
  let locations: WorkerAgentLocation[];
  try {
    locations = await ports.listLocations();
  } catch {
    return [];
  }
  if (onlyAgentDeviceId !== undefined) {
    locations = locations.filter((location) => location.agentDeviceId === onlyAgentDeviceId);
  }
  if (!isCurrent() || !locations.length) return [];
  const overrides = ports.readDisableOverrides();
  const entries = await Promise.all(locations.map(async location => {
    const { agentDeviceId, name: deviceName } = location;
    if (!isValidAgentDeviceId(agentDeviceId)) return [] as RemoteDecisionModel[];
    const shareId = providerShareIdOfAgentDeviceId(agentDeviceId);
    const share = shareId ? ports.findReceivedShare(shareId) : null;
    if (shareId && (!share || share.status !== 'active' || !share.hostOnline)) return [] as RemoteDecisionModel[];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const listed = await Promise.race([
        (async () => {
          const capReply = await ports.invoke(agentDeviceId, REMOTE_AGENT_CHANNEL, [{ op: 'caps' }]);
          if (!capReply.ok || !isCurrent()) return [] as RemoteDecisionModel[];
          const caps = parseRemoteAgentCaps(capReply.result);
          if (caps.decisions !== true) return [] as RemoteDecisionModel[];
          const items = await listRemoteHostedDecisions(async command => {
            const reply = await ports.invoke(agentDeviceId, REMOTE_AGENT_CHANNEL, [command]);
            if (!reply.ok) throw new Error(reply.error?.message ?? 'REMOTE_DECISIONS_LIST_FAILED');
            return reply.result;
          });
          if (!isCurrent()) return [] as RemoteDecisionModel[];
          if (shareId && ports.findReceivedShare(shareId)?.status !== 'active') return [] as RemoteDecisionModel[];
          const models: RemoteDecisionModel[] = [];
          for (const item of items) {
            if (!shareId && isProviderDisabled(overrides, remoteProviderDisableKey(agentDeviceId, item.providerId))) continue;
            models.push({
              id: item.id,
              provider_id: item.providerId,
              agent_device_id: agentDeviceId,
              device_name: deviceName,
              name: share ? `${item.modelName} · ${share.providerLabel}` : item.name,
              source: 'remote',
              subscription: item.subscription,
              shared: Boolean(share),
            });
          }
          return models;
        })(),
        new Promise<RemoteDecisionModel[]>(resolve => { timer = setTimeout(() => resolve([]), REMOTE_LIST_TIMEOUT_MS); }),
      ]);
      return listed;
    } catch {
      return [] as RemoteDecisionModel[];
    } finally {
      clearTimeout(timer);
    }
  }));
  if (!isCurrent()) return [];
  const all = entries.flat();
  return [
    ...all.filter(model => !model.shared),
    ...all.filter(model => model.shared),
  ];
}

export async function callRemoteDecisions(options: {
  agentDeviceId: string;
  providerId?: string;
  modelId?: string;
  questions: Record<string, unknown>;
  state: unknown;
  assertCurrent(): void;
  signal?: AbortSignal;
}): Promise<Record<string, unknown>> {
  const { agentDeviceId, providerId, modelId, questions, state, assertCurrent } = options;
  if (!isValidAgentDeviceId(agentDeviceId)) {
    throw new EvaluationError('INVALID_INPUT', '远程设备标识无效');
  }
  if (!modelId || !providerId) {
    throw new EvaluationError('MODEL_REQUIRED', '使用远程模型时必须同时指定 model_id 和 provider_id');
  }
  const plan = planTextDecisions(questions, state);
  if (typeof plan === 'string') {
    throw new EvaluationError('INVALID_INPUT', plan);
  }
  const ports = access;
  if (!ports) {
    return evaluationFailure('CONNECTION_UNAVAILABLE', '当前环境不支持远程决策模型');
  }
  const shareId = providerShareIdOfAgentDeviceId(agentDeviceId);
  if (shareId) {
    const share = ports.findReceivedShare(shareId);
    if (!share || share.status !== 'active') {
      return evaluationFailure('MODEL_NOT_AUTHORIZED', '所选分享供应商不可用或已撤销');
    }
  } else if (isProviderDisabled(ports.readDisableOverrides(), remoteProviderDisableKey(agentDeviceId, providerId))) {
    return evaluationFailure('MODEL_NOT_AUTHORIZED', '该远程供应商已停用');
  }
  assertCurrent();
  const capReply = await ports.invoke(agentDeviceId, REMOTE_AGENT_CHANNEL, [{ op: 'caps' }], { preSend: assertCurrent });
  assertCurrent();
  if (!capReply.ok) {
    return evaluationFailure('CONNECTION_UNAVAILABLE', '远程电脑当前离线或未开启远程控制');
  }
  let caps: ReturnType<typeof parseRemoteAgentCaps>;
  try {
    caps = parseRemoteAgentCaps(capReply.result);
  } catch {
    return evaluationFailure('CONNECTION_UNAVAILABLE', '远程电脑响应无效，请稍后再试');
  }
  if (caps.decisions !== true) {
    return evaluationFailure('MODEL_NOT_AUTHORIZED', '目标电脑的 Cindy 版本还不支持远程决策，请先更新目标电脑的 Cindy');
  }
  assertCurrent();
  const signal = AbortSignal.any([AbortSignal.timeout(REMOTE_RUN_TIMEOUT_MS), ...(options.signal ? [options.signal] : [])]);
  let submitted = false;
  try {
    const outcome = await runRemoteHostedDecision(async command => {
      if (command.action === 'start') {
        assertCurrent();
        submitted = true;
      }
      const reply = await ports.invoke(agentDeviceId, REMOTE_AGENT_CHANNEL, [command], command.action === 'start' ? { preSend: assertCurrent } : undefined);
      if (!reply.ok) {
        const message = reply.error?.message || reply.error?.code || 'REMOTE_DECISIONS_FAILED';
        throw Object.assign(new Error(message), { code: reply.error?.code });
      }
      return reply.result;
    }, {
      op: 'decisions',
      action: 'start',
      requestId: randomUUID(),
      providerId,
      model: modelId,
      questions,
      state,
    }, signal);
    assertCurrent();
    if (!outcome.ok) {
      return evaluationFailure(outcome.errorCode, outcome.message, outcome.retryable, outcome.outcomeKnown);
    }
    return {
      ok: true,
      model: outcome.model,
      provider_id: outcome.providerId,
      agent_device_id: agentDeviceId,
      source: 'remote',
      answers: outcome.answers,
      usage: null,
      estimated_cost: null,
    };
  } catch (error) {
    if (error instanceof EvaluationError) {
      return evaluationFailure(error.code, submitted ? `${error.message}；请求可能已经执行，请勿自动重提` : error.message, false, !submitted);
    }
    return submitted
      ? evaluationFailure('SUBMISSION_OUTCOME_UNKNOWN', '远程模型的调用结果无法确认，请勿自动重提', false, false)
      : evaluationFailure('CONNECTION_UNAVAILABLE', '远程供应商当前不可用');
  }
}
