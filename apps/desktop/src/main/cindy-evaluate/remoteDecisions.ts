import { randomUUID } from 'node:crypto';
import {
  REMOTE_AGENT_CHANNEL, REMOTE_DECISION_MAX_QUESTION_CHARS, REMOTE_NATIVE_DECISION_MAX_STATE_BYTES,
  parseRemoteAgentCaps, type InvokeResultPayload, type ProviderShareReceived,
} from '@cindy/device-link';
import { isProviderDisabled, remoteProviderDisableKey, type ModelDisableOverrides } from '@cindy/model-providers';
import type { DecisionModelExecution } from '../../shared/decisionModels.js';
import { providerShareIdOfAgentDeviceId } from '../../shared/providerShare.js';
import type { WorkerAgentLocation } from '../maker-ipc/workerAgentLocations.js';
import { EvaluationError } from './errors.js';
import { evaluationFailure } from './ownModelFailure.js';
import { listRemoteHostedDecisions, runRemoteHostedDecision, type RemoteHostedDecisionModel } from './remoteDecisionClient.js';
import { planTextDecisions } from './textDecisions.js';
import { decisionsNativeFirst, OPENAI_DECISION_MODEL, unprefixDecisionModelId } from './decisionModelExecution.js';
import { isRecord } from './decisionQuestions.js';
import { prepareState, type EvaluationContext } from './decisionInput.js';

const REMOTE_LIST_TIMEOUT_MS = 5_000;
const REMOTE_RUN_TIMEOUT_MS = 65_000;
const AGENT_DEVICE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export type RemoteDecisionModel = DecisionModelExecution & {
  id: string;
  provider_id: string;
  agent_device_id: string;
  device_name: string;
  name: string;
  source: 'remote';
  subscription: boolean;
  shared: boolean;
};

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
              execution_mode: item.execution_mode,
              capabilities: item.capabilities,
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
  return all.sort((a, b) => decisionsNativeFirst(a, b) || Number(a.shared) - Number(b.shared));
}

async function lookupRemoteModel(
  invoke: Parameters<typeof listRemoteHostedDecisions>[0],
  providerId: string,
  modelId: string,
): Promise<RemoteHostedDecisionModel | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const models = await Promise.race([
      listRemoteHostedDecisions(invoke),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('REMOTE_DECISIONS_LIST_TIMEOUT')), REMOTE_LIST_TIMEOUT_MS); }),
    ]);
    const canonical = unprefixDecisionModelId(modelId);
    return models.find(item => item.providerId === providerId && item.id === modelId)
      ?? models.find(item => item.providerId === providerId && unprefixDecisionModelId(item.id) === canonical);
  } finally {
    clearTimeout(timer);
  }
}

export async function callRemoteDecisions(options: {
  cindyTestVision?: boolean;
  agentDeviceId: string;
  providerId?: string;
  modelId?: string;
  questions: Record<string, unknown>;
  state: unknown;
  assertCurrent(): void;
  readImage?: EvaluationContext['readImage'];
  signal?: AbortSignal;
}): Promise<Record<string, unknown>> {
  const { agentDeviceId, providerId, modelId, questions, state, assertCurrent } = options;
  if (!isValidAgentDeviceId(agentDeviceId)) {
    throw new EvaluationError('INVALID_INPUT', '远程设备标识无效');
  }
  if (!modelId || !providerId) {
    throw new EvaluationError('MODEL_REQUIRED', '使用远程模型时必须同时指定 model_id 和 provider_id');
  }
  if (Object.values(questions).some(question => isRecord(question) && question.type === 'box')) {
    throw new EvaluationError('INVALID_INPUT', '远程决策模型不支持 box 题，请换用支持框选的 Cindy AI 决策模型');
  }
  if (JSON.stringify(questions).length > REMOTE_DECISION_MAX_QUESTION_CHARS) {
    throw new EvaluationError('INVALID_INPUT', '远程决策的问题内容过大，请减少问题或缩短题目');
  }
  const ports = access;
  if (!ports) {
    return evaluationFailure('CONNECTION_UNAVAILABLE', '当前环境不支持远程决策模型');
  }
  const shareId = providerShareIdOfAgentDeviceId(agentDeviceId);
  const routeDenial = () => shareId
    ? ports.findReceivedShare(shareId)?.status === 'active' ? undefined : '所选分享供应商不可用或已撤销'
    : isProviderDisabled(ports.readDisableOverrides(), remoteProviderDisableKey(agentDeviceId, providerId)) ? '该远程供应商已停用' : undefined;
  const denied = routeDenial();
  if (denied) return evaluationFailure('MODEL_NOT_AUTHORIZED', denied);
  const assertRoute = () => {
    assertCurrent();
    const denial = routeDenial();
    if (denial) throw new EvaluationError('MODEL_NOT_AUTHORIZED', denial);
  };
  assertRoute();
  const capReply = await ports.invoke(agentDeviceId, REMOTE_AGENT_CHANNEL, [{ op: 'caps' }], { preSend: assertRoute });
  assertRoute();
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
  let remoteModel: RemoteHostedDecisionModel | undefined;
  try {
    remoteModel = await lookupRemoteModel(async command => {
      const reply = await ports.invoke(agentDeviceId, REMOTE_AGENT_CHANNEL, [command], { preSend: assertRoute });
      if (!reply.ok) throw new Error('REMOTE_DECISIONS_LIST_FAILED');
      return reply.result;
    }, providerId, modelId);
  } catch {
    assertRoute();
    return evaluationFailure('CONNECTION_UNAVAILABLE', '无法读取远程决策模型的能力，请稍后再试');
  }
  assertRoute();
  let wireState = state;
  if (options.cindyTestVision) {
    if (!remoteModel?.cindyTestVision || remoteModel.id !== modelId) throw Error('CINDY_TEST_VISION_UNAVAILABLE');
  } else if (remoteModel?.execution_mode === 'native') {
    if (Object.keys(questions).length > remoteModel.capabilities.max_questions) {
      throw new EvaluationError('INVALID_INPUT', `所选模型单次最多 ${remoteModel.capabilities.max_questions} 道题`);
    }
    if (Array.isArray(state) && state.some(part => isRecord(part) && part.type === 'image_url')) {
      if (!remoteModel.capabilities.images || !options.readImage) {
        throw new EvaluationError('INVALID_INPUT', '所选远程模型或当前调用入口不支持图片材料');
      }
      wireState = await prepareState(state, { assertCurrent: assertRoute, readImage: options.readImage }, OPENAI_DECISION_MODEL);
    }
    const size = Buffer.byteLength(typeof wireState === 'string' ? wireState : JSON.stringify(wireState));
    if (size > REMOTE_NATIVE_DECISION_MAX_STATE_BYTES) {
      throw new EvaluationError('INVALID_INPUT', '远程判断材料超过 768 KiB，请缩小图片或减少材料');
    }
  } else {
    const plan = planTextDecisions(questions, state);
    if (typeof plan === 'string') throw new EvaluationError('INVALID_INPUT', plan);
  }
  const signal = AbortSignal.any([AbortSignal.timeout(REMOTE_RUN_TIMEOUT_MS), ...(options.signal ? [options.signal] : [])]);
  let submitted = false;
  try {
    const outcome = await runRemoteHostedDecision(async command => {
      if (command.action === 'start') {
        assertRoute();
        submitted = true;
      }
      const reply = await ports.invoke(agentDeviceId, REMOTE_AGENT_CHANNEL, [command], command.action === 'start' ? { preSend: assertRoute } : undefined);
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
      state: wireState,
      ...(!options.cindyTestVision && remoteModel?.execution_mode === 'native' ? { executionMode: 'native' } : {}),
    }, signal);
    assertRoute();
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
      usage: outcome.nativeUsage ?? null,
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
