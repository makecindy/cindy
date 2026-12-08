import {
  buildClientDeviceNote,
  type MessageSourceDevice,
  type MessageSourceHostDevice,
} from '@cindy/maker-shared/message-source';

const MOBILE_OUTPUT_PREFERENCE =
  '产出 HTML 等可预览成品时**优先做成自包含单文件**:样式与脚本内联,'
  + '图片用 data: URI 或公网地址,避免拆成需要同目录资源的多文件产物;'
  + '用户明确要求多文件时照常产出。'
  + '给出文件路径时同时给出结论或内容摘要,不要只回一个路径。';

const MOBILE_PATH_PREFERENCE = '给出文件路径时同时给出结论或内容摘要,不要只回一个路径。';

export function buildMobileClientPromptNote(): string {
  return (
    '[客户端说明] 以下为系统每轮自动追加的环境说明,不是用户发来的消息;'
    + '回复时不要把它当作用户的请求,也不要引用、复述或据此臆测用户意图。'
    + '本轮请求来自手机客户端(小屏、远程查看被控电脑上的文件)。'
    + MOBILE_OUTPUT_PREFERENCE
  );
}

export function buildClientEnvironmentNote(params: {
  device?: MessageSourceDevice;
  host?: MessageSourceHostDevice;
  legacyMobile?: boolean;
}): string | null {
  if (params.device) {
    const deviceNote = buildClientDeviceNote(params.device, params.host);
    return params.device.platform === 'mobile' ? `${deviceNote}${MOBILE_PATH_PREFERENCE}` : deviceNote;
  }
  return params.legacyMobile ? buildMobileClientPromptNote() : null;
}

function singleTextContent(message: unknown): string | null {
  if (typeof message === 'string') return message;
  if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.length === 0) return null;
  const [part, ...rest] = content;
  if (!part || typeof part !== 'object' || Array.isArray(part)) return null;
  const { type, text } = part as { type?: unknown; text?: unknown };
  if (type !== 'text' && type !== 'input_text' && type !== 'output_text') return null;
  if (typeof text !== 'string') return null;
  const metadataOnly = rest.every((block) => (
    block !== null && typeof block === 'object' && !Array.isArray(block)
    && (block as { type?: unknown }).type === 'mention'
  ));
  return metadataOnly ? text : null;
}

export function shouldPrependMobileClientPromptNote(
  message: unknown,
  agentKind: string,
  sessionCommandNames?: readonly string[],
): boolean {
  const text = singleTextContent(message);
  if (agentKind === 'pi') {
    const content = message && typeof message === 'object'
      ? (message as { content?: unknown }).content : null;
    const parts = Array.isArray(content) ? content : [];
    const firstText = parts.find((part) => part?.type === 'text' && typeof part.text === 'string')?.text;
    return !(text ?? firstText ?? '').trimStart().startsWith('/');
  }
  if (agentKind === 'acp') {
    const content = message && typeof message === 'object'
      ? (message as { content?: unknown }).content : null;
    const parts = Array.isArray(content) ? content : [];
    const firstText = parts.find((part) => part?.type === 'text' && typeof part.text === 'string')?.text;
    return !/^\s*\/[A-Za-z][A-Za-z0-9_-]*(?::[A-Za-z][A-Za-z0-9_-]*)?(?:\s|$)/.test(text ?? firstText ?? '');
  }
  if (agentKind !== 'claude-code') return true;
  if (text === null) return true;
  if (isBuiltinHeadCommand(text)) {
    return false;
  }
  return !startsWithSessionCommand(text, sessionCommandNames);
}

function isBuiltinHeadCommand(text: string): boolean {
  return /^\/compact(?:\s|$)/.test(text)
    || /^\/(?:(?:skill|cindy):)?learn(?:\s|$)/i.test(text.trimStart());
}

export async function readSessionCommandNamesForInput(
  session: { agentKind: string; readSessionCommandNames?(): Promise<readonly string[] | undefined> | undefined },
  message: unknown,
): Promise<readonly string[] | undefined> {
  if (session.agentKind !== 'claude-code') return undefined;
  const text = singleTextContent(message);
  if (text === null || !/^\/\S/.test(text) || isBuiltinHeadCommand(text)) return undefined;
  try {
    return await session.readSessionCommandNames?.();
  } catch {
    return undefined;
  }
}

export function startsWithSessionCommand(text: string, names?: readonly string[]): boolean {
  if (!names?.length) return false;
  const match = /^\/(\S+)/.exec(text);
  return match !== null && names.includes(match[1]!);
}

export function isSessionCommandMessage(message: unknown, names?: readonly string[]): boolean {
  const text = singleTextContent(message);
  return text !== null && startsWithSessionCommand(text, names);
}

export function stampMobileClientOrigin<T extends { fromMobileClient?: boolean }>(
  item: T,
  fromMobileClient: boolean,
): T {
  if (fromMobileClient) return { ...item, fromMobileClient: true };
  const { fromMobileClient: _ignored, ...rest } = item;
  return rest as T;
}

export interface MainOwnedInputBoundaryStamp {
  expectedClearBoundaryMs: number | null;
  expectedInputGeneration: number;
  inputAbortSignal?: AbortSignal;
}

export function attachMainOwnedInputBoundary(
  sendOpts: unknown,
  stamp: MainOwnedInputBoundaryStamp | undefined,
): unknown {
  const sanitized = stripMainOnlySendOpts(sendOpts);
  if (!stamp) return sanitized;
  if (!sanitized || typeof sanitized !== 'object' || Array.isArray(sanitized)) {
    return {
      expectedClearBoundaryMs: stamp.expectedClearBoundaryMs,
      expectedInputGeneration: stamp.expectedInputGeneration,
      ...(stamp.inputAbortSignal ? { signal: stamp.inputAbortSignal } : {}),
    };
  }
  return {
    ...(sanitized as Record<string, unknown>),
    expectedClearBoundaryMs: stamp.expectedClearBoundaryMs,
    expectedInputGeneration: stamp.expectedInputGeneration,
    ...(stamp.inputAbortSignal ? { signal: stamp.inputAbortSignal } : {}),
  };
}

const MAIN_ONLY_PERSIST_FIELDS = [
  'botTaskCoordination', 'sharedTaskAuthor', 'origin', 'sourceDevice', 'sourcePlugin', 'sourceGroup',
] as const;
const MAIN_ONLY_SEND_FIELDS = [
  'fromMobileClient',
  'fromDeviceLinkClient',
  'uiLanguage',
  'classicalStyle',
  'expectedInputGeneration',
  'expectedTurnSession',
  'expectedTurnGeneration',
  'inputAbortSignal',
  'signal',
  'reconnectRecovery',
  'onUndispatchedRetry',
  'turnPermissionPolicy',
  'toolsDisabled',
  'origin',
  'sourceDevice',
  'sourcePlugin',
  'sourceGroup',
  'sourceOrigin',
  'sharedTaskAuthor',
] as const;

export function stripMainOnlySendOpts(sendOpts: unknown): unknown {
  if (!sendOpts || typeof sendOpts !== 'object' || Array.isArray(sendOpts)) return sendOpts;
  let opts = sendOpts as Record<string, unknown>;
  const persisted = opts.persistUserMessage;
  if (
    persisted && typeof persisted === 'object' && !Array.isArray(persisted)
    && MAIN_ONLY_PERSIST_FIELDS.some((key) => key in persisted)
  ) {
    const content = { ...(persisted as Record<string, unknown>) };
    for (const key of MAIN_ONLY_PERSIST_FIELDS) delete content[key];
    opts = { ...opts, persistUserMessage: content };
  }
  if (!MAIN_ONLY_SEND_FIELDS.some((key) => key in opts)) return opts;
  const rest = { ...opts };
  for (const key of MAIN_ONLY_SEND_FIELDS) delete rest[key];
  return rest;
}

export function stampDirectSendSourceDevice(
  sendOpts: unknown,
  sourceDevice: MessageSourceDevice | undefined,
): unknown {
  const base = sendOpts && typeof sendOpts === 'object' && !Array.isArray(sendOpts)
    ? { ...(sendOpts as Record<string, unknown>) }
    : sendOpts === undefined || sendOpts === null ? {} : undefined;
  if (!base) return sendOpts;
  delete base.sourceDevice;
  if (sourceDevice) base.sourceDevice = { ...sourceDevice };
  return base;
}
