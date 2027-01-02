import { remoteAgentErrorInfo } from '../remote-agent/remoteError.js';

const REASON_TEXT = {
  'not-allowed': '提供账号的电脑没有允许这次使用',
  'below-reserve': '提供账号的电脑已达到最低保留额度',
  'usage-limit': '共享账号的可用额度已达上限',
  busy: '共享账号正在处理的请求已满',
  'source-unavailable': '提供账号的电脑上，这个账号或型号当前不可用',
  timeout: '提供账号的电脑等待生图结果超时',
  'upstream-rejected': '生图服务返回了错误',
  'invalid-result': '生图服务返回的图片无效',
  unknown: '提供账号的电脑没有给出具体原因',
} as const;

export type SharedImageFailureReason = keyof typeof REASON_TEXT;

const REASON_BY_CODE = new Map<string, SharedImageFailureReason>([
  ['REMOTE_AGENT_PROVIDER_NOT_ALLOWED', 'not-allowed'],
  ['REMOTE_AGENT_RESHARE_NOT_ALLOWED', 'not-allowed'],
  ['REMOTE_AGENT_MEMBER_BUDGET_PAUSED', 'usage-limit'],
  ['REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED', 'usage-limit'],
  ['REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED', 'usage-limit'],
  ['REMOTE_AGENT_GROUP_USAGE_LIMIT', 'usage-limit'],
  ['REMOTE_AGENT_GROUP_FULL', 'busy'],
  ['SUBSCRIPTION_ACCOUNTS_FULL', 'busy'],
  ['REMOTE_AGENT_GROUP_UNAVAILABLE', 'source-unavailable'],
  ['REMOTE_AGENT_MODEL_UNAVAILABLE', 'source-unavailable'],
]);

const REASON_BY_MESSAGE = new Map<string, SharedImageFailureReason>([
  ['No subscription account is available', 'source-unavailable'],
  ['OpenAI image account is unavailable', 'source-unavailable'],
  ['SHARED_IMAGE_INVALID', 'invalid-result'],
  ['Codex 返回中没有图片,请重试或改用 OpenAI Platform API key', 'invalid-result'],
  ['图片通道返回为空', 'invalid-result'],
  ['图片通道返回的数据不是有效图片,本次生成已取消', 'invalid-result'],
]);

const LOCAL_SOURCE_UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  'SUBSCRIPTION_ACCOUNT_UNAVAILABLE', 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED', 'SUBSCRIPTION_ACCOUNT_SIGNING_IN',
]);

const REFUSED_BEFORE_DISPATCH: ReadonlySet<SharedImageFailureReason> = new Set([
  'not-allowed', 'below-reserve', 'usage-limit', 'busy', 'source-unavailable',
]);

export class SharedImageFailure extends Error {
  constructor(readonly reason: SharedImageFailureReason, readonly notSent: boolean) {
    super('SHARED_IMAGE_UNAVAILABLE');
    this.name = 'SharedImageFailure';
  }

  get description(): string {
    return REASON_TEXT[this.reason];
  }
}

function reasonOf(error: unknown): SharedImageFailureReason {
  if (!(error instanceof Error)) return 'unknown';
  if (error.name === 'TimeoutError') return 'timeout';
  if (error.name === 'AbortError' && error.cause instanceof Error && error.cause.name === 'TimeoutError') return 'timeout';
  if (/^Codex 图像请求失败\(HTTP \d{3}\)/.test(error.message)) return 'upstream-rejected';
  const { code } = remoteAgentErrorInfo(error);
  if (code === 'MODEL_SELECTION_UNAVAILABLE') {
    return error.message.includes('"belowReserve"') ? 'below-reserve' : 'source-unavailable';
  }
  return REASON_BY_CODE.get(code) ?? REASON_BY_MESSAGE.get(error.message) ?? 'unknown';
}

function localReasonOf(error: unknown): SharedImageFailureReason {
  if (error instanceof Error && (error.message === 'SHARED_IMAGE_UNAVAILABLE'
    || LOCAL_SOURCE_UNAVAILABLE_CODES.has(remoteAgentErrorInfo(error).code))) return 'source-unavailable';
  return reasonOf(error);
}

export function sharedImageFailure(error: unknown, notSent = false): SharedImageFailure {
  return error instanceof SharedImageFailure ? error : new SharedImageFailure(reasonOf(error), notSent);
}

export async function runLocalSharedImage<T>(generate: () => Promise<T>): Promise<T> {
  try {
    return await generate();
  } catch (error) {
    const reason = localReasonOf(error);
    throw new SharedImageFailure(reason, REFUSED_BEFORE_DISPATCH.has(reason));
  }
}

export function readSharedImageFailure(reply: Record<string, unknown>): SharedImageFailure {
  const { reason, notSent } = reply;
  return new SharedImageFailure(
    typeof reason === 'string' && Object.hasOwn(REASON_TEXT, reason) ? reason as SharedImageFailureReason : 'unknown',
    notSent === true,
  );
}
