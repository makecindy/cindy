import {
  buildClientDeviceNote,
  type MessageSourceDevice,
  type MessageSourceHostDevice,
} from '@cindy/maker-shared/message-source';

const MOBILE_PATH_PREFERENCE = '给用户看的图片直接放进正文，本地图片先用 media 的 import_image。PDF、压缩包或用户要保存的原图用 deliver_files 交付，手机可预览支持的格式、保存或分享。给出文件路径时同时给出结论或内容摘要,不要只回一个路径。';

const MOBILE_OUTPUT_PREFERENCE =
  '产出 HTML 等可预览成品时**优先做成自包含单文件**:样式与脚本内联,'
  + '图片用 data: URI 或公网地址,避免拆成需要同目录资源的多文件产物;'
  + '用户明确要求多文件时照常产出。'
  + MOBILE_PATH_PREFERENCE;

export function buildMobileClientPromptNote(): string {
  return (
    '[客户端说明] 以下为系统每轮自动追加的环境说明,不是用户发来的消息;'
    + '回复时不要把它当作用户的请求,也不要引用、复述或据此臆测用户意图。'
    + '本轮请求来自手机客户端(小屏、远程查看被控电脑上的文件)。'
    + MOBILE_OUTPUT_PREFERENCE
  );
}

export const DEVICE_INPUT_ORIGIN = Symbol('device-input-origin');
export type DeviceInputOrigin = 'local' | 'remote' | 'unknown';

export function stampLocalRendererInput(opts: unknown): unknown {
  if (opts != null && (typeof opts !== 'object' || Array.isArray(opts))) return opts;
  return { ...opts, [DEVICE_INPUT_ORIGIN]: 'local' };
}

export function isDeviceInputSource(source: {
  origin?: unknown; sharedTaskAuthor?: unknown; sourcePlugin?: unknown; botTaskCoordination?: unknown;
  autoResume?: unknown; silentInput?: unknown;
} | undefined): boolean {
  return (!source?.origin || (source.origin as { kind?: unknown }).kind === 'desktop')
    && !source?.sharedTaskAuthor && !source?.sourcePlugin && !source?.botTaskCoordination
    && !source?.autoResume && !source?.silentInput;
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
  if (!Array.isArray(content) || content.length !== 1) return null;
  const part = content[0];
  if (!part || typeof part !== 'object' || Array.isArray(part)) return null;
  const { type, text } = part as { type?: unknown; text?: unknown };
  return (
    (type === 'text' || type === 'input_text' || type === 'output_text')
    && typeof text === 'string'
  ) ? text : null;
}

export function shouldPrependMobileClientPromptNote(
  message: unknown,
  agentKind: string,
  options?: { literalText?: boolean },
): boolean {
  if (options?.literalText === true) return true;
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
  return !/^\/compact(?:\s|$)/.test(text)
    && !/^\/(?:(?:skill|cindy):)?learn(?:\s|$)/i.test(text.trimStart());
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
  'sessionActiveVerified',
  'skipArchivedRestore',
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
