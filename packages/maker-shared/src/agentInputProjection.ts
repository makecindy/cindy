import { isAccountUsageLimitReachedText, readProviderBillingCode } from './errorRedaction.js';
import { stripChatQuoteMarkerLines } from './chatQuotes.js';
import { allDeepLinkSchemes, buildTaskDeepLink } from './brandIdentity.js';

export type ModelRecoveryAction = 'retry' | 'retry-source' | 'switch-source';

export function readModelRecoveryAction(value: unknown): ModelRecoveryAction | undefined {
  return value === 'retry' || value === 'retry-source' || value === 'switch-source' ? value : undefined;
}

export function formatModelRecoveryAction(
  info: { recoveryAction?: unknown; attempt?: unknown; maxAttempts?: unknown; outcome?: unknown },
  live: boolean,
  t: (key: string) => string,
): string | null {
  const action = readModelRecoveryAction(info.recoveryAction);
  if (!action) return null;
  if (!live) {
    if (info.outcome === 'succeeded') return t('chat.routeRecovery.retrySucceeded');
    if (info.outcome === 'failed') return t('chat.routeRecovery.retryFailed');
    return t('chat.routeRecovery.retryRecord');
  }
  if (action === 'switch-source') return t('chat.routeRecovery.tryAnotherSource');
  const label = t(action === 'retry-source' ? 'chat.routeRecovery.retryCurrentSource' : 'chat.routeRecovery.retrying');
  const { attempt, maxAttempts } = info;
  return modelRetryCounts(attempt, maxAttempts) ? `${label} · ${attempt}/${maxAttempts}` : label;
}

export function formatModelSourceSwitch(
  swap: { from: string; to: string; cause: string },
  t: (key: string, names: { from: string; to: string }) => string,
  prefix = 'chat.systemCard.autoResume.agentSwitch',
): string {
  return t(swap.from === swap.to ? 'chat.routeRecovery.sourceSwitched' : `${prefix}.${swap.cause}`,
    { from: swap.from, to: swap.to });
}

export function modelRetryCounts(attempt: unknown, maxAttempts: unknown): { attempt: number; maxAttempts: number } | null {
  return typeof attempt === 'number' && Number.isSafeInteger(attempt) && attempt > 0
    && typeof maxAttempts === 'number' && Number.isSafeInteger(maxAttempts) && maxAttempts >= attempt
    ? { attempt, maxAttempts } : null;
}

export const OPEN_CODE_GO_REGION_GUIDANCE = "This Go model requires Global regions. Select Global in your workspace's Privacy settings to use it.";

export function readModelRequestRetry(data: unknown, source?: unknown): {
  attempt?: number; maxAttempts?: number; providerGuidance?: string;
} | null {
  if (!data || typeof data !== 'object') return null;
  const event = data as Record<string, unknown>;
  if (event.isTerminal === true || event.willRetry !== true) return null;
  const value = event.errorStatus ?? event.status;
  const status = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : undefined;
  const message = [event.message, event.sdkError].filter(value => typeof value === 'string').join(' ');
  if (status === 401 || status === 402 || event.reason === 'acp-auth-required' || event.codexErrorInfo === 'usageLimitExceeded'
    || isAccountUsageLimitReachedText(message) || readProviderBillingCode(status, message)
    || /\b401\b|\bunauthori[sz]ed\b|Missing bearer|authentication_(?:error|failed)|invalid[\s_-]*api[\s_-]*key|api key not valid/i.test(message)) return null;
  const counts = modelRetryCounts(event.retryAttempt, event.maxRetries);
  if (source === 'pi' && event.isTerminal === false && event.errorStatus === 400
    && event.message === JSON.stringify({ message: OPEN_CODE_GO_REGION_GUIDANCE })) {
    return { ...counts, providerGuidance: OPEN_CODE_GO_REGION_GUIDANCE };
  }
  if (counts) return counts;
  const legacy = typeof event.message === 'string' && /\bReconnecting(?:\.{3}|…)\s*(\d+)\s*\/\s*(\d+)\b/i.exec(event.message);
  return legacy ? modelRetryCounts(Number(legacy[1]), Number(legacy[2])) ?? {} : {};
}

export const CODEX_RESUME_NOT_READY_MARKER = '[CODEX_RESUME_NOT_READY]';

export const CODEX_RESUME_NOT_READY_WIRE_MESSAGE =
  `${CODEX_RESUME_NOT_READY_MARKER} Codex can't resume this task right now. Try again shortly.`;

export function isCodexResumeNotReadyProjectionError(error: string): boolean {
  return error.includes(CODEX_RESUME_NOT_READY_MARKER);
}

const TARGET_MODEL_WINDOW_UNVERIFIED_RE =
  /^(?:\[PRECONDITION_FAILED\]\s*|PRECONDITION_FAILED:\s*)?target context window could not be verified(?: \([^()]*\))?; runtime selection was not changed(?!\w)/;
const DIAGNOSTIC_MODEL = String.raw`(?:\[redacted\]|[A-Za-z0-9][\w.-]*(?:/[A-Za-z0-9][\w.-]*)*(?::[A-Za-z0-9][\w.-]*)?)`;
const REMOTE_MODEL_WINDOW_REFUSAL_RE = new RegExp(
  String.raw`^(?:\[PRECONDITION_FAILED\]\s*|PRECONDITION_FAILED:\s*)?Cannot switch (?:from (${DIAGNOSTIC_MODEL}) )?to (${DIAGNOSTIC_MODEL})\. `
    + String.raw`(?:(The remote model catalog is stale)\. Select the previous model or retry after the catalog refreshes\.`
    + String.raw`|(?:The target context window could not be verified in the remote catalog|(The remote catalog could not be checked))\. `
    + String.raw`Select the previous model or one with a known context window\.)$`,
);

export function readRemoteModelWindowRefusal(error: string) {
  const text = error.trim();
  if (TARGET_MODEL_WINDOW_UNVERIFIED_RE.test(text)) {
    return { reason: 'targetModelWindowUnverified', from: null, to: null } as const;
  }
  const match = REMOTE_MODEL_WINDOW_REFUSAL_RE.exec(text);
  if (!match) return null;
  const [, from, to, stale, unchecked] = match;
  return {
    reason: stale ? 'remoteModelCatalogStale'
      : unchecked ? 'remoteModelCatalogUnchecked' : 'targetModelWindowUnverified',
    from: from === '[redacted]' ? null : from,
    to: to === '[redacted]' ? null : to,
  } as const;
}

export function remoteModelWindowPair(
  refusal: ReturnType<typeof readRemoteModelWindowRefusal> | undefined,
  current?: string | null,
  pending?: string | null,
): string {
  return current && pending && refusal?.from === current && refusal.to === pending
    ? `${current} → ${pending}\n` : '';
}

export function remoteModelVersionMismatch(
  devices: readonly { deviceId: string; online: boolean; appVersion: string | null; isSelf?: boolean }[] | null | undefined,
  hostDeviceId: string | null | undefined,
  agentDeviceId: string | null | undefined,
) {
  if (!devices || !agentDeviceId || hostDeviceId === agentDeviceId) return null;
  const version = (value: string | null | undefined) =>
    typeof value === 'string' && value.length <= 64
      ? /^v?(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?)$/.exec(value.trim())?.[1] : undefined;
  const host = version(devices.find(d => d.online && (hostDeviceId ? d.deviceId === hostDeviceId : d.isSelf))?.appVersion);
  const supplier = version(devices.find(d => d.online && d.deviceId === agentDeviceId)?.appVersion);
  return host && supplier && host !== supplier ? { host, supplier } : null;
}

export function isWorkdirMissingProjectionError(error: string | null | undefined): boolean {
  return typeof error === 'string' && error.startsWith('WORKDIR_MISSING: ');
}

export function worktreeRestoreRecheckKey(error: string | null | undefined, recovery: unknown): string | null {
  if (!isWorkdirMissingProjectionError(error)) return null;
  if (recovery && typeof recovery === 'object' && 'kind' in recovery && recovery.kind === 'queue-head'
    && 'workdirFailureId' in recovery && typeof recovery.workdirFailureId === 'string' && recovery.workdirFailureId) {
    return recovery.workdirFailureId;
  }
  return error ?? null;
}

export const AGENT_MESSAGE_REFERENCE_MAX_CHARS = 12_000;

interface AgentInputReferenceBase {
  start: number;
  end: number;
  href: string;
}

export interface AgentInputMessageReference extends AgentInputReferenceBase {
  kind: 'message';
  sessionId: string;
  messageClientId: string;
  text?: string;
  truncated?: boolean;
}

export interface AgentInputSessionReference extends AgentInputReferenceBase {
  kind: 'session';
  sessionId: string;
  title?: string;
}

export interface AgentInputProjectReference extends AgentInputReferenceBase {
  kind: 'project';
  name: string;
  workingDir: string;
}

export interface AgentInputBrowserTabReference extends AgentInputReferenceBase {
  kind: 'browser-tab';
  tabId: string;
  title?: string;
  url: string;
}

export interface AgentInputDesktopWindowReference extends AgentInputReferenceBase {
  kind: 'desktop-window';
  windowId: number;
  pid: number;
  appName: string;
  title?: string;
}

export interface AgentInputPluginResourceReference extends AgentInputReferenceBase {
  kind: 'plugin-resource';
  ghostId: string;
  tool: string;
  resourceId: string;
  pluginName: string;
  label: string;
  description?: string;
}

export interface AgentInputBotReference extends AgentInputReferenceBase {
  kind: 'bot';
  botId: string;
  name: string;
  hostSnapshot?: AgentInputBotHostSnapshot;
}

export interface AgentInputTodoReference extends AgentInputReferenceBase {
  kind: 'todo';
  botId: string;
  todoId: string;
  title: string;
}

export interface AgentInputBotHostSnapshot {
  availability: 'ready' | 'degraded' | 'failed' | 'unverified' | 'unavailable';
  activity: 'working' | 'idle' | 'unknown';
  activeDelegations: number;
  mainSessionId?: string;
  reason?: string;
}

export type AgentInputReference =
  | AgentInputMessageReference
  | AgentInputSessionReference
  | AgentInputProjectReference
  | AgentInputBrowserTabReference
  | AgentInputDesktopWindowReference
  | AgentInputPluginResourceReference
  | AgentInputBotReference
  | AgentInputTodoReference;

export interface AgentFacingTextSource {
  text: string;
  quotesEncoded?: boolean;
  agentReferences?: readonly AgentInputReference[];
  sessionRefDevices?: Readonly<Record<string, string>>;
  sendToSession?: AgentSendToSessionHint;
  sessionRead?: AgentSessionReadHint;
}

export interface AgentSendToSessionHint {
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
  supportsRemote: boolean;
  initiatorSessionId?: string;
}

export interface AgentSessionReadHint {
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
  supportsRemote: boolean;
  supportsTaskDigest?: boolean;
  selfDeviceId?: string;
}

export function resolveAgentSendToSessionHint(options: {
  agentKind?: string;
  remoteHostId?: string | null;
  reviewMode?: boolean;
  supportsRemote?: boolean;
  hasHelperMcp?: boolean;
  hasSendToSession?: boolean;
}): AgentSendToSessionHint | undefined {
  if (options.reviewMode === true) return undefined;
  const agentKind = options.agentKind === 'cc' ? 'claude-code' : options.agentKind;
  if (agentKind === 'acp') {
    if (options.hasHelperMcp !== true || options.hasSendToSession !== true) return undefined;
  } else if (agentKind !== 'claude-code' && agentKind !== 'codex' && agentKind !== 'pi') {
    return undefined;
  }
  if (options.remoteHostId && agentKind !== 'pi') return undefined;
  return {
    agentKind,
    supportsRemote: options.supportsRemote === true,
  };
}

export function resolveAgentSessionReadHint(options: {
  agentKind?: string;
  remoteHostId?: string | null;
  reviewMode?: boolean;
  supportsRemote?: boolean;
  supportsTaskDigest?: boolean;
  hasHelperMcp?: boolean;
  selfDeviceId?: string | null;
}): AgentSessionReadHint | undefined {
  if (options.reviewMode === true) return undefined;
  const agentKind = options.agentKind === 'cc' ? 'claude-code' : options.agentKind;
  if (agentKind === 'acp') {
    if (options.hasHelperMcp !== true) return undefined;
  } else if (agentKind !== 'claude-code' && agentKind !== 'codex' && agentKind !== 'pi') {
    return undefined;
  }
  if (options.remoteHostId && agentKind !== 'pi' && options.hasHelperMcp !== true) {
    return undefined;
  }
  return {
    agentKind,
    supportsRemote: options.supportsRemote === true,
    ...(options.supportsTaskDigest !== undefined
      ? { supportsTaskDigest: options.supportsTaskDigest }
      : {}),
    ...(options.selfDeviceId ? { selfDeviceId: options.selfDeviceId } : {}),
  };
}

export interface BoundedAgentReferenceText {
  text: string;
  truncated: boolean;
}

function replaceLoneSurrogates(text: string): string {
  return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\ufffd');
}

export function boundAgentReferenceText(
  value: string,
  cap = AGENT_MESSAGE_REFERENCE_MAX_CHARS,
): BoundedAgentReferenceText {
  const text = value.trim();
  if (text.length <= cap) return { text: replaceLoneSurrogates(text), truncated: false };
  let end = cap;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: replaceLoneSurrogates(text.slice(0, end)), truncated: true };
}

export function agentInputMessageReferenceKey(sessionId: string, messageClientId: string): string {
  return `${sessionId}\u0000${messageClientId}`;
}

export function collectInlineMessageReferenceKeys(
  references: readonly AgentInputReference[] | undefined,
): Set<string> {
  const keys = new Set<string>();
  for (const reference of references ?? []) {
    if (reference.kind !== 'message') continue;
    if (!reference.text?.trim()) continue;
    keys.add(agentInputMessageReferenceKey(reference.sessionId, reference.messageClientId));
  }
  return keys;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function stripDeepLinkPrefix(
  href: string,
  route:
    | 'session/' | 'project/' | 'browser-tab/' | 'desktop-window/' | 'plugin-resource/' | 'bot/'
    | 'bot-todo/',
): string | null {
  for (const scheme of allDeepLinkSchemes()) {
    const prefix = `${scheme}://${route}`;
    if (href.startsWith(prefix)) return href.slice(prefix.length);
  }
  return null;
}

export function buildBotReferenceHref(botId: string): string {
  const scheme = allDeepLinkSchemes()[0];
  return `${scheme}://bot/${encodeURIComponent(botId)}`;
}

export function parseBotReferenceHref(href: string): { botId: string } | null {
  const rest = stripDeepLinkPrefix(href, 'bot/');
  if (rest === null || rest.length > 256 || rest.includes('/') || rest.includes('?') || rest.includes('#')) {
    return null;
  }
  const botId = decodeBoundedComponent(rest, 128);
  if (!botId || botId.includes('/') || /[\u0000-\u001f\u007f\u2028\u2029]/.test(botId)) return null;
  return { botId };
}

export function buildPluginResourceReferenceHref(args: {
  ghostId: string;
  tool: string;
  resourceId: string;
}): string {
  const scheme = allDeepLinkSchemes()[0];
  const strictEncode = (value: string) => encodeURIComponent(value)
    .replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${scheme}://plugin-resource/${strictEncode(args.ghostId)}/${strictEncode(args.tool)}/${strictEncode(args.resourceId)}`;
}

export function parsePluginResourceReferenceHref(
  href: string,
): { ghostId: string; tool: string; resourceId: string } | null {
  const rest = stripDeepLinkPrefix(href, 'plugin-resource/');
  if (rest === null || rest.length > 1_500 || rest.includes('?') || rest.includes('#')) return null;
  const [rawGhostId, rawTool, rawResourceId, ...extra] = rest.split('/');
  if (extra.length > 0) return null;
  const ghostId = decodeBoundedComponent(rawGhostId, 32);
  const tool = decodeBoundedComponent(rawTool, 64);
  const resourceId = decodeBoundedComponent(rawResourceId, 256);
  if (
    !ghostId
    || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(ghostId)
    || !tool
    || !/^[a-z][a-z0-9_-]{0,63}$/.test(tool)
    || !resourceId
    || /[\u0000-\u001f\u007f\u2028\u2029]/.test(resourceId)
  ) return null;
  return { ghostId, tool, resourceId };
}

function decodeBoundedComponent(value: string, maxLength: number): string | null {
  try {
    const decoded = decodeURIComponent(value);
    return decoded && decoded.length <= maxLength ? decoded : null;
  } catch {
    return null;
  }
}

function queryValue(query: string, key: string, maxLength: number): string | null {
  for (const pair of query.split('&')) {
    const equalsIndex = pair.indexOf('=');
    if (equalsIndex <= 0 || pair.slice(0, equalsIndex) !== key) continue;
    return decodeBoundedComponent(pair.slice(equalsIndex + 1), maxLength);
  }
  return null;
}

export function parseBrowserTabReferenceHref(
  href: string,
): { tabId: string; url: string } | null {
  const rest = stripDeepLinkPrefix(href, 'browser-tab/');
  if (rest === null || rest.length > 5_000) return null;
  const hashIndex = rest.indexOf('#');
  const withoutHash = hashIndex >= 0 ? rest.slice(0, hashIndex) : rest;
  const queryIndex = withoutHash.indexOf('?');
  if (queryIndex <= 0) return null;
  const tabId = decodeBoundedComponent(withoutHash.slice(0, queryIndex), 256);
  const url = queryValue(withoutHash.slice(queryIndex + 1), 'url', 4_096);
  if (!tabId || !url) return null;
  try {
    const protocol = new URL(url).protocol;
    return protocol === 'http:' || protocol === 'https:' ? { tabId, url } : null;
  } catch {
    return null;
  }
}

export function parseDesktopWindowReferenceHref(
  href: string,
): { pid: number; windowId: number; appName: string } | null {
  const rest = stripDeepLinkPrefix(href, 'desktop-window/');
  if (rest === null || rest.length > 1_000) return null;
  const hashIndex = rest.indexOf('#');
  const withoutHash = hashIndex >= 0 ? rest.slice(0, hashIndex) : rest;
  const queryIndex = withoutHash.indexOf('?');
  if (queryIndex <= 0) return null;
  const [rawPid, rawWindowId, ...extra] = withoutHash.slice(0, queryIndex).split('/');
  if (extra.length > 0) return null;
  const pid = Number(rawPid);
  const windowId = Number(rawWindowId);
  const appName = queryValue(withoutHash.slice(queryIndex + 1), 'app', 200);
  if (
    !Number.isSafeInteger(pid)
    || pid <= 0
    || !Number.isSafeInteger(windowId)
    || windowId < 0
    || !appName
  ) return null;
  return { pid, windowId, appName };
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

function parseSessionHref(
  href: string,
): { sessionId: string; messageClientId: string | null } | null {
  const rest = stripDeepLinkPrefix(href, 'session/');
  if (rest === null) return null;
  const hashIndex = rest.indexOf('#');
  const withoutHash = hashIndex >= 0 ? rest.slice(0, hashIndex) : rest;
  const queryIndex = withoutHash.indexOf('?');
  const rawSessionId = stripTrailingSlashes(
    queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash
  );
  if (!rawSessionId) return null;
  let sessionId: string;
  try {
    sessionId = decodeURIComponent(rawSessionId);
  } catch {
    return null;
  }
  if (!sessionId) return null;
  let messageClientId: string | null = null;
  if (queryIndex >= 0) {
    const query = withoutHash.slice(queryIndex + 1);
    for (const pair of query.split('&')) {
      const equalsIndex = pair.indexOf('=');
      if (equalsIndex <= 0 || pair.slice(0, equalsIndex) !== 'message') continue;
      const rawMessageClientId = pair.slice(equalsIndex + 1);
      if (!rawMessageClientId) break;
      try {
        messageClientId = decodeURIComponent(rawMessageClientId) || null;
      } catch {
        messageClientId = null;
      }
      break;
    }
  }
  return { sessionId, messageClientId };
}

export function buildTodoReferenceHref(botId: string, todoId: string): string {
  const scheme = allDeepLinkSchemes()[0];
  return `${scheme}://bot-todo/${encodeURIComponent(botId)}/${encodeURIComponent(todoId)}`;
}

export function parseTodoReferenceHref(href: string): { botId: string; todoId: string } | null {
  const rest = stripDeepLinkPrefix(href, 'bot-todo/');
  if (rest === null || rest.length > 512 || rest.includes('?') || rest.includes('#')) return null;
  const [rawBotId, rawTodoId, ...extra] = rest.split('/');
  if (extra.length > 0 || !rawBotId || !rawTodoId) return null;
  const botId = decodeBoundedComponent(rawBotId, 128);
  const todoId = decodeBoundedComponent(rawTodoId, 128);
  const invalid = (value: string | null) =>
    !value || value.includes('/') || /[\u0000-\u001f\u007f\u2028\u2029]/.test(value);
  if (invalid(botId) || invalid(todoId)) return null;
  return { botId: botId!, todoId: todoId! };
}

function parseProjectHref(href: string): { workingDir: string } | null {
  const rest = stripDeepLinkPrefix(href, 'project/');
  if (rest === null) return null;
  const hashIndex = rest.indexOf('#');
  const withoutHash = hashIndex >= 0 ? rest.slice(0, hashIndex) : rest;
  const queryIndex = withoutHash.indexOf('?');
  const rawWorkingDir = stripTrailingSlashes(
    queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash
  );
  if (!rawWorkingDir) return null;
  try {
    const workingDir = decodeURIComponent(rawWorkingDir);
    return workingDir ? { workingDir } : null;
  } catch {
    return null;
  }
}

function referenceSpanMatchesHref(span: string, href: string): boolean {
  return span === href || (
    span.startsWith('[')
    && span.endsWith(`](${href})`)
  );
}

function readReference(
  value: unknown,
  sourceText: string,
): AgentInputReference | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (
    !Number.isSafeInteger(candidate.start)
    || !Number.isSafeInteger(candidate.end)
    || !nonEmptyString(candidate.href)
  ) return null;
  const start = candidate.start as number;
  const end = candidate.end as number;
  if (start < 0 || end <= start || end > sourceText.length) return null;
  if (!referenceSpanMatchesHref(sourceText.slice(start, end), candidate.href)) return null;

  if (candidate.kind === 'message') {
    const target = parseSessionHref(candidate.href);
    if (!target?.messageClientId) return null;
    return {
      kind: 'message',
      start,
      end,
      href: candidate.href,
      sessionId: target.sessionId,
      messageClientId: target.messageClientId,
      ...(typeof candidate.text === 'string' ? { text: candidate.text } : {}),
      ...(candidate.truncated === true ? { truncated: true } : {}),
    };
  }
  if (candidate.kind === 'session') {
    const target = parseSessionHref(candidate.href);
    if (!target || target.messageClientId) return null;
    return {
      kind: 'session',
      start,
      end,
      href: candidate.href,
      sessionId: target.sessionId,
      ...(nonEmptyString(candidate.title) ? { title: candidate.title } : {}),
    };
  }
  if (candidate.kind === 'project' && nonEmptyString(candidate.name)) {
    const target = parseProjectHref(candidate.href);
    if (!target) return null;
    return {
      kind: 'project',
      start,
      end,
      href: candidate.href,
      name: candidate.name,
      workingDir: target.workingDir,
    };
  }
  if (candidate.kind === 'browser-tab') {
    const target = parseBrowserTabReferenceHref(candidate.href);
    if (!target) return null;
    return {
      kind: 'browser-tab',
      start,
      end,
      href: candidate.href,
      tabId: target.tabId,
      url: target.url,
      ...(nonEmptyString(candidate.title) ? { title: candidate.title } : {}),
    };
  }
  if (candidate.kind === 'desktop-window') {
    const target = parseDesktopWindowReferenceHref(candidate.href);
    if (!target) return null;
    return {
      kind: 'desktop-window',
      start,
      end,
      href: candidate.href,
      windowId: target.windowId,
      pid: target.pid,
      appName: target.appName,
      ...(nonEmptyString(candidate.title) ? { title: candidate.title } : {}),
    };
  }
  if (
    candidate.kind === 'plugin-resource'
    && nonEmptyString(candidate.pluginName)
    && candidate.pluginName.length <= 128
    && nonEmptyString(candidate.label)
    && candidate.label.length <= 128
  ) {
    const target = parsePluginResourceReferenceHref(candidate.href);
    if (!target) return null;
    return {
      kind: 'plugin-resource',
      start,
      end,
      href: candidate.href,
      ...target,
      pluginName: oneLine(candidate.pluginName),
      label: oneLine(candidate.label),
      ...(nonEmptyString(candidate.description) && candidate.description.length <= 256
        ? { description: oneLine(candidate.description) }
        : {}),
    };
  }
  if (
    candidate.kind === 'bot'
    && nonEmptyString(candidate.name)
    && candidate.name.length <= 128
  ) {
    const target = parseBotReferenceHref(candidate.href);
    if (!target) return null;
    const hostSnapshot = readBotHostSnapshot(candidate.hostSnapshot);
    return {
      kind: 'bot',
      start,
      end,
      href: candidate.href,
      botId: target.botId,
      name: oneLine(candidate.name),
      ...(hostSnapshot ? { hostSnapshot } : {}),
    };
  }
  if (candidate.kind === 'todo') return readTodoReference(candidate, start, end);
  return null;
}

function readTodoReference(
  candidate: Record<string, unknown>,
  start: number,
  end: number,
): AgentInputTodoReference | null {
  if (!nonEmptyString(candidate.title) || candidate.title.length > 300) return null;
  const target = parseTodoReferenceHref(candidate.href as string);
  if (!target) return null;
  return {
    kind: 'todo',
    start,
    end,
    href: candidate.href as string,
    botId: target.botId,
    todoId: target.todoId,
    title: oneLine(candidate.title),
  };
}

function readBotHostSnapshot(value: unknown): AgentInputBotHostSnapshot | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  const availability = typeof candidate.availability === 'string'
    ? candidate.availability
    : '';
  const activity = typeof candidate.activity === 'string' ? candidate.activity : '';
  const activeDelegations = candidate.activeDelegations;
  if (
    !['ready', 'degraded', 'failed', 'unverified', 'unavailable'].includes(availability)
    || !['working', 'idle', 'unknown'].includes(activity)
    || !Number.isSafeInteger(activeDelegations)
    || (activeDelegations as number) < 0
    || (activeDelegations as number) > 10_000
  ) return null;
  const reason = typeof candidate.reason === 'string'
    ? oneLine(candidate.reason).slice(0, 240)
    : '';
  const mainSessionId = typeof candidate.mainSessionId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(candidate.mainSessionId)
    ? candidate.mainSessionId
    : '';
  return {
    availability: availability as AgentInputBotHostSnapshot['availability'],
    activity: activity as AgentInputBotHostSnapshot['activity'],
    activeDelegations: activeDelegations as number,
    ...(mainSessionId ? { mainSessionId } : {}),
    ...(reason ? { reason } : {}),
  };
}

export function readAgentInputReferences(
  value: unknown,
  sourceText: string,
): AgentInputReference[] {
  if (!Array.isArray(value)) return [];
  const references = value
    .map((candidate) => readReference(candidate, sourceText))
    .filter((candidate): candidate is AgentInputReference => candidate !== null)
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const nonOverlapping: AgentInputReference[] = [];
  let previousEnd = 0;
  for (const reference of references) {
    if (reference.start < previousEnd) continue;
    nonOverlapping.push(reference);
    previousEnd = reference.end;
  }
  return nonOverlapping;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

const MESSAGE_REFERENCE_LABEL_MAX = 240;

export function visibleAgentReferenceLabel(reference: AgentInputReference, messageFallback: string, sessionFallback: string): string {
  if (reference.kind === 'message') {
    const text =
      oneLine(reference.text ?? '') || messageFallback;
    return text.length <= MESSAGE_REFERENCE_LABEL_MAX
      ? text
      : `${text.slice(0, MESSAGE_REFERENCE_LABEL_MAX - 1)}…`;
  }
  if (reference.kind === 'session') {
    return oneLine(reference.title ?? '') || sessionFallback;
  }
  if (reference.kind === 'project') return oneLine(reference.name) || reference.workingDir;
  if (reference.kind === 'browser-tab') return oneLine(reference.title ?? '') || reference.url;
  if (reference.kind === 'desktop-window') {
    return oneLine(reference.title ?? '') || oneLine(reference.appName);
  }
  if (reference.kind === 'bot') return oneLine(reference.name) || reference.botId;
  if (reference.kind === 'todo') return oneLine(reference.title) || reference.todoId;
  return oneLine(reference.label) || reference.resourceId;
}

function quotedMetadata(value: string): string {
  return JSON.stringify(value)
    .replace(/\[/g, '\\u005b')
    .replace(/\]/g, '\\u005d')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export const PROJECTED_SESSION_LINKS_NOTE_MARKER = '[Session links note]';
const DEFAULT_ON_DEMAND_HISTORY_LIMIT = 20;

function isScopedSharedTaskDeviceId(deviceId: string | null | undefined): boolean {
  return typeof deviceId === 'string' && deviceId.length > 128 && deviceId.startsWith('[');
}

function createPlainSessionDeepLinkRegex(): RegExp {
  const schemeGroup = allDeepLinkSchemes()
    .map((scheme) => scheme.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  return new RegExp(
    `(?:${schemeGroup}):\\/\\/session\\/([A-Za-z0-9%~_-]+)(?:\\?([A-Za-z0-9%&=~._-]*))?`,
    'g',
  );
}

function isLinkEncodable(value: string): boolean {
  try {
    encodeURIComponent(value);
    return true;
  } catch {
    return false;
  }
}

function parsePlainSessionQuery(rawQuery: string): {
  cleanQuery: string;
  trailingPunctuation: string;
  messageClientId?: string;
  deviceId?: string;
} {
  let queryEnd = rawQuery.length;
  while (queryEnd > 0 && '.,;:!?'.includes(rawQuery[queryEnd - 1])) queryEnd -= 1;
  const cleanQuery = rawQuery.slice(0, queryEnd);
  const trailingPunctuation = rawQuery.slice(queryEnd);
  let messageClientId: string | undefined;
  let deviceId: string | undefined;
  for (const pair of cleanQuery.split('&')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const key = pair.slice(0, eq);
    if (key !== 'message' && key !== 'device') continue;
    if (key === 'message' ? messageClientId !== undefined : deviceId !== undefined) continue;
    try {
      const decoded = decodeURIComponent(pair.slice(eq + 1));
      if (!decoded) continue;
      if (key === 'message') messageClientId = decoded;
      else deviceId = decoded;
    } catch {
    }
  }
  return { cleanQuery, trailingPunctuation, messageClientId, deviceId };
}

function formatBoundedReadCall(targetSessionId: string, readHint: AgentSessionReadHint): string {
  const supportsDigest = readHint.supportsTaskDigest !== false;
  if (readHint.agentKind === 'pi') {
    if (supportsDigest) {
      return `call cindy_mcp_call_tool with server="cindy_helper", tool="call_tool", and args={"name":"get_task_digest","args":{"session_id":${JSON.stringify(targetSessionId)}}} first (compact ≤2KB summary); if verbatim messages are needed, use args={"name":"get_chat_history","args":{"session_ids":[${JSON.stringify(targetSessionId)}],"limit":${DEFAULT_ON_DEMAND_HISTORY_LIMIT}}}`;
    }
    return `call cindy_mcp_call_tool with server="cindy_helper", tool="call_tool", and args={"name":"get_chat_history","args":{"session_ids":[${JSON.stringify(targetSessionId)}],"limit":${DEFAULT_ON_DEMAND_HISTORY_LIMIT}}}`;
  }
  if (supportsDigest) {
    return `call cindy_helper's call_tool with name="get_task_digest" (session_id=${JSON.stringify(targetSessionId)}) first (compact ≤2KB summary); if verbatim messages are needed, call name="get_chat_history" (session_ids=[${JSON.stringify(targetSessionId)}], limit=${DEFAULT_ON_DEMAND_HISTORY_LIMIT})`;
  }
  return `call cindy_helper's call_tool with name="get_chat_history" (session_ids=[${JSON.stringify(targetSessionId)}], limit=${DEFAULT_ON_DEMAND_HISTORY_LIMIT})`;
}

function formatSendToSessionCall(targetSessionId: string, sendHint: AgentSendToSessionHint): string {
  return sendHint.agentKind === 'pi'
    ? `call cindy_mcp_call_tool with server="cindy_helper", tool="call_tool", and args={"name":"send_to_session","args":{"target_session_id":${JSON.stringify(targetSessionId)},"message":"<message>"}}`
    : `call cindy_helper's call_tool with name="send_to_session" and args containing target_session_id=${JSON.stringify(targetSessionId)} and message="<message>"`;
}

function formatSessionReferenceAction(
  sessionId: string,
  effectiveDeviceId: string | null,
  readHint: AgentSessionReadHint | undefined,
  sendHint: AgentSendToSessionHint | undefined,
): string | null {
  if (!readHint && !sendHint) return null;
  const isRemoteTarget = Boolean(effectiveDeviceId);
  const canReadTarget = Boolean(readHint) && (!isRemoteTarget || readHint!.supportsRemote);
  const canSendTarget = Boolean(sendHint) && (!isRemoteTarget || sendHint!.supportsRemote);
  const readTargetId = effectiveDeviceId ? `${effectiveDeviceId}::${sessionId}` : sessionId;
  const sendTargetId = effectiveDeviceId && sendHint?.supportsRemote
    ? `${effectiveDeviceId}::${sessionId}`
    : sessionId;
  const remoteClause = isRemoteTarget
    ? ' Use the deviceId::sessionId form because this conversation is on another computer.'
    : '';

  if (canReadTarget && canSendTarget) {
    return `Action: this is the conversation the user referenced. History messages are not pre-injected; if you need its status or messages, ${formatBoundedReadCall(readTargetId, readHint!)}. Do not send merely because it is referenced; answer, read, or summarize it unless the surrounding request asks for delivery. If the user asks you to send a message to this conversation, ${formatSendToSessionCall(sendTargetId, sendHint!)}.${remoteClause}`;
  }
  if (canReadTarget) {
    if (isRemoteTarget && sendHint) {
      return `Action: this conversation is on another computer, and this task cannot send messages to it directly. History messages are not pre-injected; if you need its status or messages, ${formatBoundedReadCall(readTargetId, readHint!)}.${remoteClause}`;
    }
    return `Action: this is the conversation the user referenced. History messages are not pre-injected; if you need its status or messages, ${formatBoundedReadCall(readTargetId, readHint!)}.${remoteClause}`;
  }
  if (canSendTarget) {
    return `Action: this is the conversation the user referenced. Do not send merely because it is referenced; answer, read, or summarize it unless the surrounding request asks for delivery. If the user asks you to send a message to this conversation, ${formatSendToSessionCall(sendTargetId, sendHint!)}.${remoteClause}`;
  }
  if (isRemoteTarget) {
    if (sendHint) {
      return 'Action: this conversation is on another computer, and this task cannot send messages to it directly. History messages are not pre-injected, and cross-computer reading is unavailable in this task.';
    }
    return 'Action: this conversation is on another computer. History messages are not pre-injected, and cross-computer reading is unavailable in this task.';
  }
  return null;
}

interface ProjectedSessionLinkTarget {
  sessionId: string;
  deviceId?: string | null;
  explicitDeviceId?: string | null;
}

function appendUniqueSessionLink(
  links: ProjectedSessionLinkTarget[],
  seen: Set<string>,
  link: ProjectedSessionLinkTarget,
): void {
  const key = JSON.stringify([link.sessionId, link.deviceId ?? null, link.explicitDeviceId ?? null]);
  if (seen.has(key)) return;
  seen.add(key);
  links.push(link);
}

function formatMixedSessionLinksClassification(
  links: readonly ProjectedSessionLinkTarget[],
  readHint: AgentSessionReadHint,
): string {
  const lines = links.map((link) => {
    const label = quotedMetadata(buildTaskDeepLink(link.sessionId, link.explicitDeviceId ?? link.deviceId ?? null));
    if (!link.deviceId) {
      return `- ${label} -> local task (use session_id ${quotedMetadata(link.sessionId)})`;
    }
    const target = quotedMetadata(`${link.deviceId}::${link.sessionId}`);
    return readHint.supportsRemote
      ? `- ${label} -> another computer (device ${quotedMetadata(link.deviceId)}, use ${target})`
      : `- ${label} -> another computer (device ${quotedMetadata(link.deviceId)}, unavailable to read in this task)`;
  });
  const header = readHint.supportsRemote
    ? 'Use the following targets in link order.'
    : 'Read only the local targets below and do not strip ?device= from another computer to query it locally.';
  return `${header}\n${lines.join('\n')}`;
}

export function formatPlainSessionLinksReadNote(
  readHint: AgentSessionReadHint,
  options: {
    hasLocalLink?: boolean;
    hasRemoteLink?: boolean;
    hasReferencedConversationBlocks?: boolean;
    links?: readonly ProjectedSessionLinkTarget[];
  } = {},
): string {
  const hasRemote = options.hasRemoteLink === true;
  const hasLocal = options.hasLocalLink === true;
  const subject = options.hasReferencedConversationBlocks
    ? 'Account conversations in references or cindy://session/<id> links (not shared-task links)'
    : 'Referenced account cindy://session/<id> links (not shared-task links)';
  if (hasRemote && !hasLocal && !readHint.supportsRemote) {
    return `${PROJECTED_SESSION_LINKS_NOTE_MARKER} ${subject} point to another computer. History messages are not pre-injected, and cross-computer reading is unavailable in this task.`;
  }
  const readCall = formatBoundedReadCall('<id>', readHint);
  const links = options.links ?? [];
  const hasMixedClassification = hasLocal && hasRemote && links.length > 0;
  let remoteSuffix = '';
  if (hasMixedClassification) {
    const routing = readHint.supportsRemote ? ' For links to another computer only, pass "<deviceId>::<id>".' : '';
    remoteSuffix = routing + '\n' + formatMixedSessionLinksClassification(links, readHint);
  } else if (hasRemote && readHint.supportsRemote) {
    remoteSuffix = ' For links with ?device=<deviceId>, pass "<deviceId>::<id>".';
  } else if (hasRemote) {
    remoteSuffix = readHint.selfDeviceId
      ? ' Only a matching ?device= identifies this computer. Do not strip a different device ID to query another computer locally.'
      : ' Links with ?device=<deviceId> belong to another computer and cannot be read directly from this task.';
  }
  return `${PROJECTED_SESSION_LINKS_NOTE_MARKER} ${subject} do not include pre-injected history. When needed, ${readCall}.${remoteSuffix}`;
}

function knownSessionDevice(
  sessionRefDevices: Readonly<Record<string, string>> | undefined,
  sessionId: string,
): string | null {
  if (!sessionRefDevices || !Object.hasOwn(sessionRefDevices, sessionId)) return null;
  const deviceId: unknown = sessionRefDevices[sessionId];
  return typeof deviceId === 'string' ? deviceId : null;
}

function projectPlainSessionLinksInLiteral(
  literal: string,
  sessionRefDevices: Readonly<Record<string, string>> | undefined,
  selfDeviceId: string | undefined,
): { text: string; hasLocalLink: boolean; hasRemoteLink: boolean; links: ProjectedSessionLinkTarget[] } {
  if (!literal.includes('://session/')) {
    return { text: literal, hasLocalLink: false, hasRemoteLink: false, links: [] };
  }
  let hasLocalLink = false;
  let hasRemoteLink = false;
  const links: ProjectedSessionLinkTarget[] = [];
  const seen = new Set<string>();
  const regex = createPlainSessionDeepLinkRegex();
  const text = literal.replace(regex, (fullMatch, rawSessionId: string, rawQuery: string | undefined) => {
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(rawSessionId ?? '');
    } catch {
      return fullMatch;
    }
    if (!sessionId) return fullMatch;
    const parsedQuery = parsePlainSessionQuery(rawQuery ?? '');
    if (parsedQuery.messageClientId) return fullMatch;
    const rawDeviceId = parsedQuery.deviceId ?? knownSessionDevice(sessionRefDevices, sessionId);
    const sharedTask = isScopedSharedTaskDeviceId(rawDeviceId);
    const effectiveDeviceId = sharedTask || rawDeviceId !== selfDeviceId ? rawDeviceId : null;
    if (!sharedTask) {
      if (effectiveDeviceId) hasRemoteLink = true;
      else hasLocalLink = true;
      appendUniqueSessionLink(links, seen, {
        sessionId,
        deviceId: effectiveDeviceId,
        explicitDeviceId: parsedQuery.deviceId ?? effectiveDeviceId,
      });
    }

    if (!parsedQuery.deviceId && effectiveDeviceId) {
      const encodedDevice = `device=${encodeURIComponent(effectiveDeviceId)}`;
      if (rawQuery === undefined) {
        return `${fullMatch}?${encodedDevice}`;
      }
      const prefix = fullMatch.slice(0, fullMatch.length - rawQuery.length);
      const separator = parsedQuery.cleanQuery.length > 0 ? '&' : '';
      return `${prefix}${parsedQuery.cleanQuery}${separator}${encodedDevice}${parsedQuery.trailingPunctuation}`;
    }
    return fullMatch;
  });
  return { text, hasLocalLink, hasRemoteLink, links };
}

function sessionReferenceLinkDevice(href: string): string | null {
  const query = href.split('#', 1)[0].split('?')[1];
  return query ? new URLSearchParams(query).get('device') : null;
}

export function buildLateSessionReferenceReadNote(
  wireText: string,
  readHint: AgentSessionReadHint | undefined,
): string | null {
  if (!readHint || !wireText) return null;
  if (wireText.includes(PROJECTED_SESSION_LINKS_NOTE_MARKER)) return null;

  let hasUnactionedBlock = false;
  let hasLocalLink = false;
  let hasRemoteLink = false;
  const links: ProjectedSessionLinkTarget[] = [];
  const seenLinks = new Set<string>();
  const markAccountReference = (deviceId: string | null | undefined, isBlock = false, sessionId?: string) => {
    if (isScopedSharedTaskDeviceId(deviceId)) return;
    if (isBlock) hasUnactionedBlock = true;
    const effectiveDeviceId = deviceId && deviceId !== readHint.selfDeviceId ? deviceId : null;
    if (effectiveDeviceId) hasRemoteLink = true;
    else hasLocalLink = true;
    if (sessionId) {
      appendUniqueSessionLink(links, seenLinks, {
        sessionId,
        deviceId: effectiveDeviceId,
        explicitDeviceId: deviceId ?? null,
      });
    }
  };
  const scanLiteral = (literal: string) => {
    const projected = projectPlainSessionLinksInLiteral(literal, undefined, readHint.selfDeviceId);
    hasLocalLink ||= projected.hasLocalLink;
    hasRemoteLink ||= projected.hasRemoteLink;
    for (const link of projected.links) appendUniqueSessionLink(links, seenLinks, link);
  };
  const markers = [...wireText.matchAll(/(END_)?(SESSION_REFERENCE_DATA_V1)|\[(\/)?(Referenced (?:conversation|message))\]/g)];
  const lastOpen = new Map<string, number>();
  const closes = new Map<number, RegExpExecArray>();
  for (const marker of markers) {
    const kind = marker[2] ?? marker[4];
    if (!marker[1] && !marker[3]) {
      lastOpen.set(kind, marker.index);
      continue;
    }
    const open = lastOpen.get(kind);
    if (open !== undefined) closes.set(open, marker);
    lastOpen.delete(kind);
  }
  let cursor = 0;
  for (const marker of markers) {
    const close = closes.get(marker.index);
    if (!close || marker.index < cursor) continue;
    scanLiteral(wireText.slice(cursor, marker.index));
    cursor = close.index + close[0].length;
    if (marker[4] !== 'Referenced conversation') continue;
    const block = wireText.slice(marker.index + marker[0].length, close.index);
    if (block.includes('\nAction: ')) continue;
    const blockLines = block.split('\n');
    const sessionLine = blockLines.find((line) => line.startsWith('Session ID: '));
    let sessionId: string | undefined;
    if (sessionLine) {
      try {
        const parsed: unknown = JSON.parse(sessionLine.slice('Session ID: '.length));
        if (typeof parsed === 'string' && parsed) sessionId = parsed;
      } catch {
      }
    }
    if (sessionId && !isLinkEncodable(sessionId)) continue;
    const link = blockLines.find((line) => line.startsWith('Task link: '));
    if (!link) {
      markAccountReference(null, true, sessionId);
      continue;
    }
    try {
      const href: unknown = JSON.parse(link.slice('Task link: '.length));
      if (typeof href === 'string') markAccountReference(sessionReferenceLinkDevice(href), true, sessionId);
    } catch {
      continue;
    }
  }
  scanLiteral(wireText.slice(cursor));
  if (!hasLocalLink && !hasRemoteLink) return null;
  return formatPlainSessionLinksReadNote(readHint, {
    hasLocalLink,
    hasRemoteLink,
    hasReferencedConversationBlocks: hasUnactionedBlock,
    links,
  });
}

function formatReference(
  reference: AgentInputReference,
  readHint: AgentSessionReadHint | undefined,
  sendToSession: AgentSendToSessionHint | undefined,
  sessionRefDevices: Readonly<Record<string, string>> | undefined,
): string {
  if (reference.kind === 'message') {
    const bounded = boundAgentReferenceText(reference.text ?? '');
    const truncated = reference.truncated === true || bounded.truncated;
    return [
      '[Referenced message]',
      `Session ID: ${quotedMetadata(reference.sessionId)}`,
      `Message ID: ${quotedMetadata(reference.messageClientId)}`,
      'Content:',
      bounded.text || '(message content unavailable)',
      ...(truncated ? ['[Content truncated]'] : []),
      '[/Referenced message]',
    ].join('\n');
  }
  if (reference.kind === 'session') {
    const queryDeviceId = sessionReferenceLinkDevice(reference.href);
    const rawDeviceId = queryDeviceId || knownSessionDevice(sessionRefDevices, reference.sessionId);
    const sharedTask = isScopedSharedTaskDeviceId(rawDeviceId);
    const effectiveDeviceId = rawDeviceId && rawDeviceId !== readHint?.selfDeviceId
      ? rawDeviceId
      : null;
    const linkDeviceId = sharedTask ? rawDeviceId : effectiveDeviceId;
    const taskLink = sharedTask && queryDeviceId ? reference.href
      : linkDeviceId ? buildTaskDeepLink(reference.sessionId, linkDeviceId) : null;
    const action = sharedTask ? null : formatSessionReferenceAction(
      reference.sessionId,
      effectiveDeviceId,
      readHint,
      sendToSession,
    );
    return [
      '[Referenced conversation]',
      `Title: ${quotedMetadata(oneLine(reference.title ?? '') || `Conversation ${reference.sessionId}`)}`,
      `Session ID: ${quotedMetadata(reference.sessionId)}`,
      ...(taskLink ? [`Task link: ${quotedMetadata(taskLink)}`] : []),
      ...(action ? [action] : []),
      '[/Referenced conversation]',
    ].join('\n');
  }
  if (reference.kind === 'browser-tab') {
    return [
      '[Referenced browser tab]',
      `Title: ${quotedMetadata(oneLine(reference.title ?? '') || reference.url)}`,
      `URL: ${quotedMetadata(reference.url)}`,
      `Tab ID: ${quotedMetadata(reference.tabId)}`,
      '[/Referenced browser tab]',
    ].join('\n');
  }
  if (reference.kind === 'desktop-window') {
    return [
      '[Referenced desktop window]',
      `Title: ${quotedMetadata(oneLine(reference.title ?? '') || reference.appName)}`,
      `Application: ${quotedMetadata(oneLine(reference.appName))}`,
      `PID: ${reference.pid}`,
      `Window ID: ${reference.windowId}`,
      '[/Referenced desktop window]',
    ].join('\n');
  }
  if (reference.kind === 'plugin-resource') {
    return [
      '[Referenced plugin resource]',
      `Plugin: ${quotedMetadata(oneLine(reference.pluginName))} (${reference.ghostId})`,
      `Resource ID: ${quotedMetadata(reference.resourceId)}`,
      `Label: ${quotedMetadata(oneLine(reference.label))}`,
      ...(reference.description
        ? [`Summary: ${quotedMetadata(oneLine(reference.description))}`]
        : []),
      `Search tool: ${reference.tool}`,
      'Resolution: call the search tool with query equal to the Resource ID.',
      '[/Referenced plugin resource]',
    ].join('\n');
  }
  if (reference.kind === 'bot') {
    const snapshot = reference.hostSnapshot;
    const contactAction = !sendToSession
      ? 'This task cannot send messages to this buddy. If the user asks for contact, explain that delivery is unavailable in this task.'
      : !snapshot?.mainSessionId || snapshot.availability === 'unavailable'
        ? 'This buddy cannot be contacted from the current Host status. If the user asks for contact, explain the unavailable or unresolved main chat; do not invent a recipient or claim delivery.'
        : snapshot.mainSessionId.includes('::') && !sendToSession.supportsRemote
          ? 'This task cannot send messages to this buddy on another computer. If the user asks for contact, explain that cross-computer delivery is unavailable.'
          : `If the user asks to contact this buddy, ${formatSendToSessionCall(snapshot.mainSessionId, sendToSession)} once for its main chat, with a message composed for the user's request.`;
    return [
      '[Referenced Cindy Bot]',
      `Name: ${quotedMetadata(oneLine(reference.name))}`,
      `Bot ID: ${quotedMetadata(reference.botId)}`,
      'Intent: the user explicitly selected this Bot as a collaboration target.',
      'Resolution: the host already resolved this exact stable Bot ID. Do not list Bots, search chat history, or inspect another task runtime merely to identify or locate it.',
      ...(snapshot
        ? [
            `Host status: availability=${snapshot.availability}; activity=${snapshot.activity}.`,
            ...(snapshot.reason ? [`Host note: ${quotedMetadata(snapshot.reason)}`] : []),
          ]
        : [
            "Host status: not refreshed. Do not invent availability or activity.",
          ]),
      `Action: infer intent from the surrounding request. Answer status questions from Host status without sending a new message. ${contactAction}`,
      "Boundary: Do not blindly forward the surrounding user text. A buddy message only confirms delivery, not that any work is done.",
      '[/Referenced Cindy Bot]',
    ].join('\n');
  }
  if (reference.kind === 'todo') {
    return [
      '[Referenced todo]',
      `Title: ${quotedMetadata(oneLine(reference.title))}`,
      `Todo ID: ${quotedMetadata(reference.todoId)}`,
      'Owner: the user picked this item from your own Todo list; the surrounding text says what to do with it.',
      'Resolution: read it with list_teammate_todos and record any change with update_teammate_todo using this exact Todo ID. Do not create a new item for it.',
      '[/Referenced todo]',
    ].join('\n');
  }
  const scoped = /^(device|remote):([^:]+):([\s\S]+)$/.exec(reference.workingDir);
  return [
    '[Referenced project]',
    `Name: ${quotedMetadata(oneLine(reference.name))}`,
    ...(scoped ? [`Project key: ${quotedMetadata(reference.workingDir)}`] : []),
    `Working directory: ${quotedMetadata(scoped?.[3] ?? reference.workingDir)}`,
    '[/Referenced project]',
  ].join('\n');
}

function projectLiteralText(text: string, quotesEncoded: boolean): string {
  return quotesEncoded ? stripChatQuoteMarkerLines(text) : text;
}

export function projectAgentFacingText(source: AgentFacingTextSource): string {
  const references = readAgentInputReferences(source.agentReferences, source.text);
  const stripMarkers = source.quotesEncoded === true;
  const effectiveReadHint: AgentSessionReadHint | undefined =
    source.sessionRead ?? (source.sendToSession
      ? {
          agentKind: source.sendToSession.agentKind,
          supportsRemote: source.sendToSession.supportsRemote,
        }
      : undefined);

  let hasPlainLocalLink = false;
  let hasPlainRemoteLink = false;
  const plainLinks: ProjectedSessionLinkTarget[] = [];
  const seenPlainLinks = new Set<string>();
  const projectLiteralSegment = (segment: string): string => {
    const base = projectLiteralText(segment, stripMarkers);
    const projected = projectPlainSessionLinksInLiteral(
      base,
      source.sessionRefDevices,
      effectiveReadHint?.selfDeviceId,
    );
    if (projected.hasLocalLink) hasPlainLocalLink = true;
    if (projected.hasRemoteLink) hasPlainRemoteLink = true;
    for (const link of projected.links) appendUniqueSessionLink(plainLinks, seenPlainLinks, link);
    return projected.text;
  };

  let body: string;
  if (references.length === 0) {
    body = projectLiteralSegment(source.text);
  } else {
    const parts: string[] = [];
    let cursor = 0;
    for (const reference of references) {
      parts.push(projectLiteralSegment(source.text.slice(cursor, reference.start)));
      parts.push(
        formatReference(
          reference,
          effectiveReadHint,
          source.sendToSession,
          source.sessionRefDevices,
        ),
      );
      cursor = reference.end;
    }
    parts.push(projectLiteralSegment(source.text.slice(cursor)));
    body = parts.join('');
  }

  if ((hasPlainLocalLink || hasPlainRemoteLink) && effectiveReadHint) {
    const note = formatPlainSessionLinksReadNote(effectiveReadHint, {
      hasLocalLink: hasPlainLocalLink,
      hasRemoteLink: hasPlainRemoteLink,
      links: plainLinks,
    });
    return body.length > 0 ? `${body}\n\n${note}` : note;
  }
  return body;
}

export function projectLiteralUserText(
  source: AgentFacingTextSource,
  labelReference?: (reference: AgentInputReference) => string | null,
): string {
  const references = readAgentInputReferences(source.agentReferences, source.text);
  const stripMarkers = source.quotesEncoded === true;
  if (references.length === 0) return projectLiteralText(source.text, stripMarkers).trim();

  const parts: string[] = [];
  let cursor = 0;
  for (const reference of references) {
    parts.push(projectLiteralText(source.text.slice(cursor, reference.start), stripMarkers));
    parts.push(labelReference?.(reference) ?? '');
    cursor = reference.end;
  }
  parts.push(projectLiteralText(source.text.slice(cursor), stripMarkers));
  return parts.join('').trim();
}

export function describeAgentInputReference(reference: AgentInputReference): string | null {
  if (reference.kind === 'session') return oneLine(reference.title ?? '') || null;
  if (reference.kind === 'project') return oneLine(reference.name) || null;
  if (reference.kind === 'browser-tab') return oneLine(reference.title ?? reference.url) || null;
  if (reference.kind === 'desktop-window') {
    return oneLine(reference.title ?? reference.appName) || null;
  }
  if (reference.kind === 'plugin-resource') return oneLine(reference.label) || null;
  if (reference.kind === 'bot') return oneLine(reference.name) || null;
  if (reference.kind === 'todo') return oneLine(reference.title) || null;
  return oneLine(reference.text ?? '') || null;
}

export function projectPersistedAgentFacingUserText(content: unknown): string | null {
  let value = content;
  if (typeof value === 'string') {
    if (!value || (value[0] !== '{' && value[0] !== '[')) return null;
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.text !== 'string') return null;
  return projectAgentFacingText({
    text: record.text,
    quotesEncoded: record.quotesEncoded === true,
    agentReferences: readAgentInputReferences(record.agentReferences, record.text),
  });
}
export function insertUnsentInputs<T>(
  history: readonly T[],
  unsent: readonly T[],
  userTime: (row: T) => number,
  unsentTime: (row: T) => number,
): readonly T[] {
  if (unsent.length === 0) return history;
  const result = [...history];
  for (const row of unsent) {
    const receivedAt = unsentTime(row);
    const nextTurn = result.findIndex(item => userTime(item) > receivedAt);
    if (nextTurn === -1) result.push(row);
    else result.splice(nextTurn, 0, row);
  }
  return result;
}

export type AgentInputTailRecoveryAction = 'retry' | 'continue' | 'dismiss';

export interface AgentInputTailRecovery {
  id: string;
  action: AgentInputTailRecoveryAction;
  targetClientId?: string;
}

const TAIL_RECOVERY_ID_MAX_CHARS = 128;

function readTailRecoveryId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= TAIL_RECOVERY_ID_MAX_CHARS && value.trim() === value
    ? value : undefined;
}

export function readAgentInputTailRecovery(value: unknown): AgentInputTailRecovery | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const id = readTailRecoveryId(record.id);
  const action = record.action;
  if (!id || (action !== 'retry' && action !== 'continue' && action !== 'dismiss')) return null;
  const targetClientId = typeof record.targetClientId === 'string' && record.targetClientId.length > 0
    ? record.targetClientId : undefined;
  if (action === 'retry' && !targetClientId) return null;
  return { id, action, ...(action === 'retry' ? { targetClientId } : {}) };
}

export function readExpectedTailRecoveryId(opts: unknown): string | null | undefined {
  if (!opts || typeof opts !== 'object' || !Object.hasOwn(opts, 'expectedTailRecoveryId')) return undefined;
  const value = (opts as { expectedTailRecoveryId?: unknown }).expectedTailRecoveryId;
  if (value === undefined) return undefined;
  return readTailRecoveryId(value) ?? null;
}
