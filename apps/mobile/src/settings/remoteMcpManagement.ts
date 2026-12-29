import {
  DEVICE_REMOTE_SETTINGS_CHANNEL,
  parseDeviceRemoteSettingsOpenReply,
} from '@cindy/device-link';
import type { DeviceLinkInvokeOptions } from '@/device-link/DeviceLinkContext';

export type RemoteMcpTransport = 'http' | 'sse';

export type RemoteMcpActionLabel =
  | 'management.actions.create'
  | 'management.actions.edit'
  | 'management.setToken'
  | 'management.removeToken'
  | 'management.setHeader'
  | 'management.removeHeader'
  | 'management.actions.delete';

export interface RemoteMcpManagementOption {
  value: string;
  label: string;
}

export interface RemoteMcpManagementField {
  name: string;
  label: string;
  kind: 'text' | 'password' | 'textarea' | 'select';
  required: boolean;
  maxLength: number;
  value?: string;
  options?: RemoteMcpManagementOption[];
}

export interface RemoteMcpManagementAction {
  id: string;
  label: string;
  intent: string;
  confirmation?: string;
  fields: RemoteMcpManagementField[];
  expiresAt: number;
}

export interface RemoteMcpServerSummary {
  description?: string;
  itemId: string;
  serverId: string;
  name: string;
  url: string;
  transport: RemoteMcpTransport;
  hasToken: boolean;
  headerNames: string[];
  actions: {
    edit?: RemoteMcpManagementAction;
    setToken?: RemoteMcpManagementAction;
    removeToken?: RemoteMcpManagementAction;
    setHeader?: RemoteMcpManagementAction;
    removeHeader?: RemoteMcpManagementAction;
    delete?: RemoteMcpManagementAction;
  };
}

export type RemoteMcpDeviceStatus =
  | 'supported'
  | 'host-unsupported'
  | 'update-required'
  | 'revoked'
  | 'unavailable';

export interface RemoteMcpDeviceSnapshot {
  status: RemoteMcpDeviceStatus;
  runtimeKind?: 'desktop' | 'host';
  createAction?: RemoteMcpManagementAction;
  servers: RemoteMcpServerSummary[];
  errorCode?: string;
}

export type RemoteMcpOperationFailureReason =
  | 'changed'
  | 'expired'
  | 'clear-credentials-first'
  | 'invalid-input'
  | 'revoked'
  | 'unsupported'
  | 'unknown'
  | 'failed';

export type RemoteMcpOperationOutcome =
  | { ok: true }
  | { ok: false; reason: RemoteMcpOperationFailureReason; code?: string };

export type RemoteMcpEditField = 'name' | 'url' | 'transport';

export interface RemoteMcpEditDraft {
  name: string;
  url: string;
  transport: RemoteMcpTransport;
}

export interface RemoteMcpCreateSubmission {
  name: string;
  url: string;
  transport: RemoteMcpTransport;
}

export type RemoteMcpEditorTarget =
  | {
    kind: 'create';
    deviceId: string;
    deviceName: string;
    action: RemoteMcpManagementAction | null;
    createUnconfirmed?: boolean;
  }
  | { kind: 'manage'; deviceId: string; deviceName: string; server: RemoteMcpServerSummary }
  | {
    kind: 'edit';
    deviceId: string;
    deviceName: string;
    server: RemoteMcpServerSummary;
    baseDraft: RemoteMcpEditDraft;
    action: RemoteMcpManagementAction | null;
    conflictingFields?: RemoteMcpEditField[];
  }
  | { kind: 'token'; deviceId: string; deviceName: string; server: RemoteMcpServerSummary; action: RemoteMcpManagementAction | null }
  | { kind: 'header'; deviceId: string; deviceName: string; server: RemoteMcpServerSummary; action: RemoteMcpManagementAction | null };

export type RemoteMcpEditorRebindResult =
  | { status: 'rebound'; editor: RemoteMcpEditorTarget; mergedEditDraft?: RemoteMcpEditDraft }
  | { status: 'retry-refresh'; editor: RemoteMcpEditorTarget }
  | { status: 'close'; reason: 'revoked' | 'unsupported' | 'changed' };

export type RemoteMcpInvoke = (
  deviceId: string,
  channel: string,
  args?: unknown[],
  opts?: DeviceLinkInvokeOptions,
) => Promise<unknown>;

export interface InferredMcpUrlDefaults {
  valid: boolean;
  normalizedUrl: string;
  suggestedName: string;
  suggestedTransport: RemoteMcpTransport;
}

interface ParsedManagementItem {
  description?: string;
  id: string;
  label: string;
  actions: RemoteMcpManagementAction[];
}

interface ParsedManagementPage {
  kind: 'page';
  section: string;
  items: ParsedManagementItem[];
  offset: number;
  nextOffset?: number;
}

interface ParsedManagementOperation {
  kind: 'operation';
  operationId: string;
  phase: string;
  code?: string;
}

const MAX_LIST_PAGES = 128;
const MAX_SERVER_NAME_LENGTH = 60;
const FORBIDDEN_HEADER_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const HEADER_TOKEN_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const GENERIC_PATH_SEGMENTS = new Set(['mcp', 'sse', 'api', 'v1', 'v2', 'rpc', 'http', 'stream']);
const STATUS_CONFIRM_DELAYS_MS = [350, 900];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function extractErrorMeta(error: unknown): { code: string | null; message: string } {
  const code = isRecord(error) && typeof error.code === 'string' ? error.code : null;
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : isRecord(error) && typeof error.message === 'string'
        ? error.message
        : '';
  return { code, message };
}

export function classifyRemoteMcpError(error: unknown): 'update-required' | 'revoked' | 'unavailable' {
  const { code, message } = extractErrorMeta(error);
  const combined = `${code ?? ''} ${message}`;
  if (
    code === 'CHANNEL_NOT_ALLOWED'
    || code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED'
    || combined.includes('CHANNEL_NOT_ALLOWED')
    || combined.includes('CLOUD_SETTINGS_UNSUPPORTED')
    || combined.includes('MANAGEMENT_UNAVAILABLE')
    || combined.includes('not allowed remotely')
  ) {
    return 'update-required';
  }
  if (
    code === 'ACCESS_REVOKED'
    || code === 'REMOTE_DISABLED'
    || combined.includes('ACCESS_REVOKED')
    || combined.includes('REMOTE_DISABLED')
    || combined.includes('CLOUD_SETTINGS_SCOPE_CHANGED')
  ) {
    return 'revoked';
  }
  return 'unavailable';
}

export function isValidMcpHeaderName(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return false;
  if (FORBIDDEN_HEADER_NAMES.has(trimmed)) return false;
  return HEADER_TOKEN_RE.test(trimmed);
}

export function inferMcpDefaultsFromUrl(rawUrl: string): InferredMcpUrlDefaults {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, normalizedUrl: '', suggestedName: '', suggestedTransport: 'http' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, normalizedUrl: trimmed, suggestedName: '', suggestedTransport: 'http' };
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
    || parsed.username
    || parsed.password
    || parsed.hash
  ) {
    return { valid: false, normalizedUrl: trimmed, suggestedName: '', suggestedTransport: 'http' };
  }
  const pathname = parsed.pathname.toLowerCase();
  const transportParam = parsed.searchParams.get('transport')?.toLowerCase();
  const suggestedTransport: RemoteMcpTransport =
    transportParam === 'sse'
    || pathname.endsWith('/sse')
    || pathname.includes('/sse/')
      ? 'sse'
      : 'http';

  const hostParts = parsed.hostname
    .replace(/^www\./i, '')
    .split('.')
    .filter(Boolean);
  const pathSegments = parsed.pathname
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && !GENERIC_PATH_SEGMENTS.has(segment.toLowerCase()));

  let candidate = '';
  if (hostParts.length === 1) {
    candidate = pathSegments[0] ?? hostParts[0] ?? '';
  } else if (hostParts.length >= 2) {
    const first = hostParts[0]!;
    const second = hostParts[1]!;
    candidate = first.toLowerCase() === 'mcp' || first.toLowerCase() === 'api'
      ? second
      : first;
  }
  const suggestedName = candidate
    .replace(/[-_]+/g, ' ')
    .trim()
    .slice(0, MAX_SERVER_NAME_LENGTH);

  return {
    valid: true,
    normalizedUrl: trimmed,
    suggestedName,
    suggestedTransport,
  };
}

function parseField(raw: unknown): RemoteMcpManagementField | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.name !== 'string'
    || typeof raw.label !== 'string'
    || (raw.kind !== 'text' && raw.kind !== 'password' && raw.kind !== 'textarea' && raw.kind !== 'select')
    || typeof raw.required !== 'boolean'
    || typeof raw.maxLength !== 'number'
  ) {
    return null;
  }
  let options: RemoteMcpManagementOption[] | undefined;
  if (raw.options !== undefined) {
    if (!Array.isArray(raw.options)) return null;
    options = [];
    for (const option of raw.options) {
      if (!isRecord(option) || typeof option.value !== 'string' || typeof option.label !== 'string') {
        return null;
      }
      options.push({ value: option.value, label: option.label });
    }
  }
  return {
    name: raw.name,
    label: raw.label,
    kind: raw.kind,
    required: raw.required,
    maxLength: raw.maxLength,
    ...(typeof raw.value === 'string' ? { value: raw.value } : {}),
    ...(options ? { options } : {}),
  };
}

function parseAction(raw: unknown): RemoteMcpManagementAction | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.id !== 'string'
    || !raw.id
    || typeof raw.label !== 'string'
    || typeof raw.intent !== 'string'
    || typeof raw.expiresAt !== 'number'
    || !Array.isArray(raw.fields)
  ) {
    return null;
  }
  const fields: RemoteMcpManagementField[] = [];
  for (const field of raw.fields) {
    const parsed = parseField(field);
    if (!parsed) return null;
    fields.push(parsed);
  }
  return {
    id: raw.id,
    label: raw.label,
    intent: raw.intent,
    ...(typeof raw.confirmation === 'string' ? { confirmation: raw.confirmation } : {}),
    fields,
    expiresAt: raw.expiresAt,
  };
}

function parseManagementEnvelope(raw: unknown):
  | { ok: true; management: ParsedManagementPage | ParsedManagementOperation }
  | { ok: false; code?: string } {
  if (!isRecord(raw)) return { ok: false, code: 'CLOUD_SETTINGS_INVALID_RESPONSE' };
  if (raw.ok !== true) {
    return {
      ok: false,
      code: typeof raw.code === 'string' ? raw.code : 'CLOUD_SETTINGS_UNAVAILABLE',
    };
  }
  const m = raw.management;
  if (!isRecord(m) || typeof m.kind !== 'string') {
    return { ok: false, code: 'CLOUD_SETTINGS_INVALID_RESPONSE' };
  }
  if (m.kind === 'page') {
    if (typeof m.section !== 'string' || !Array.isArray(m.items)) {
      return { ok: false, code: 'CLOUD_SETTINGS_INVALID_RESPONSE' };
    }
    const items: ParsedManagementItem[] = [];
    for (const item of m.items) {
      if (
        !isRecord(item)
        || typeof item.id !== 'string'
        || !item.id
        || typeof item.label !== 'string'
        || !Array.isArray(item.actions)
      ) {
        return { ok: false, code: 'CLOUD_SETTINGS_INVALID_RESPONSE' };
      }
      const actions: RemoteMcpManagementAction[] = [];
      for (const action of item.actions) {
        const parsedAction = parseAction(action);
        if (!parsedAction) return { ok: false, code: 'CLOUD_SETTINGS_INVALID_RESPONSE' };
        actions.push(parsedAction);
      }
      items.push({ id: item.id, label: item.label, actions,
        ...(typeof item.description === 'string' && { description: item.description.slice(0, 512) }) });
    }
    const offset = typeof m.offset === 'number' && Number.isInteger(m.offset) && m.offset >= 0 ? m.offset : 0;
    const nextOffset = typeof m.nextOffset === 'number' && Number.isInteger(m.nextOffset) && m.nextOffset > 0
      ? m.nextOffset
      : undefined;
    return {
      ok: true,
      management: { kind: 'page', section: m.section, items, offset, nextOffset },
    };
  }
  if (m.kind === 'operation') {
    if (typeof m.operationId !== 'string' || !m.operationId || typeof m.phase !== 'string') {
      return { ok: false, code: 'CLOUD_SETTINGS_INVALID_RESPONSE' };
    }
    return {
      ok: true,
      management: {
        kind: 'operation',
        operationId: m.operationId,
        phase: m.phase,
        ...(typeof m.code === 'string' ? { code: m.code } : {}),
      },
    };
  }
  return { ok: false, code: 'CLOUD_SETTINGS_INVALID_RESPONSE' };
}

function findAction(
  actions: readonly RemoteMcpManagementAction[],
  label: RemoteMcpActionLabel,
): RemoteMcpManagementAction | undefined {
  return actions.find((action) => action.label === label);
}

function fieldValue(action: RemoteMcpManagementAction | undefined, name: string): string {
  return action?.fields.find((field) => field.name === name)?.value ?? '';
}

function projectServers(items: readonly ParsedManagementItem[]): {
  createAction?: RemoteMcpManagementAction;
  servers: RemoteMcpServerSummary[];
} {
  let createAction: RemoteMcpManagementAction | undefined;
  const servers: RemoteMcpServerSummary[] = [];
  for (const item of items) {
    if (item.id === 'mcp:create') {
      createAction ??= findAction(item.actions, 'management.actions.create');
      continue;
    }
    const setToken = findAction(item.actions, 'management.setToken');
    if (!setToken) continue;
    const edit = findAction(item.actions, 'management.actions.edit');
    const removeToken = findAction(item.actions, 'management.removeToken');
    const setHeader = findAction(item.actions, 'management.setHeader');
    const removeHeader = findAction(item.actions, 'management.removeHeader');
    const del = findAction(item.actions, 'management.actions.delete');
    const rawTransport = fieldValue(edit, 'transport');
    const transport: RemoteMcpTransport = rawTransport === 'sse' ? 'sse' : 'http';
    const headerField = removeHeader?.fields.find((field) => field.name === 'headerName');
    const headerNames = (headerField?.options ?? []).map((option) => option.value);
    const serverId = item.id.startsWith('mcp:') ? item.id.slice(4) : item.id;
    servers.push({
      itemId: item.id,
      ...(item.description && { description: item.description }),
      serverId,
      name: fieldValue(edit, 'name') || item.label,
      url: fieldValue(edit, 'url'),
      transport,
      hasToken: Boolean(removeToken),
      headerNames,
      actions: {
        edit,
        setToken,
        removeToken,
        setHeader,
        removeHeader,
        delete: del,
      },
    });
  }
  return { createAction, servers };
}

export function mapManagementCodeToReason(code?: string): RemoteMcpOperationFailureReason {
  switch (code) {
    case 'MANAGEMENT_CHANGED':
    case 'CONFLICT':
      return 'changed';
    case 'MANAGEMENT_ACTION_EXPIRED':
    case 'MANAGEMENT_EXPIRED':
      return 'expired';
    case 'MANAGEMENT_MCP_CLEAR_CREDENTIALS_FIRST':
      return 'clear-credentials-first';
    case 'MANAGEMENT_INVALID_INPUT':
    case 'INVALID_PARAMS':
      return 'invalid-input';
    case 'CLOUD_SETTINGS_SCOPE_CHANGED':
    case 'MANAGEMENT_OWNER_CHANGED':
    case 'ACCESS_REVOKED':
    case 'REMOTE_DISABLED':
      return 'revoked';
    case 'MANAGEMENT_UNAVAILABLE':
    case 'UNSUPPORTED_CAPABILITY':
    case 'CLOUD_SETTINGS_UNSUPPORTED':
      return 'unsupported';
    default:
      return 'failed';
  }
}

export function generateRemoteMcpOperationId(): string {
  const cryptoObj = globalThis.crypto as { randomUUID?: () => string; getRandomValues?: (arr: Uint8Array) => Uint8Array } | undefined;
  if (typeof cryptoObj?.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof cryptoObj?.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function listRemoteMcpForDevice(
  invoke: RemoteMcpInvoke,
  deviceId: string,
  options?: { preSend?: () => void },
): Promise<RemoteMcpDeviceSnapshot> {
  try {
    const rawOpen = await invoke(
      deviceId,
      DEVICE_REMOTE_SETTINGS_CHANNEL,
      [{ op: 'open' }],
      { noResultCache: true, preSend: options?.preSend },
    );
    const opened = parseDeviceRemoteSettingsOpenReply(rawOpen);
    if (!opened) {
      return { status: 'unavailable', servers: [], errorCode: 'CLOUD_SETTINGS_INVALID_RESPONSE' };
    }
    if (!opened.managementV1) {
      return {
        status: opened.runtimeKind === 'host' ? 'host-unsupported' : 'update-required',
        runtimeKind: opened.runtimeKind,
        servers: [],
      };
    }

    const allItems: ParsedManagementItem[] = [];
    const seenIds = new Set<string>();
    let offset = 0;

    for (let pageIndex = 0; pageIndex < MAX_LIST_PAGES; pageIndex += 1) {
      const rawPage = await invoke(
        deviceId,
        DEVICE_REMOTE_SETTINGS_CHANNEL,
        [{ op: 'command', command: { kind: 'manage', command: { operation: 'list', section: 'mcp', offset } } }],
        { noResultCache: true, preSend: options?.preSend },
      );
      const unwrapped = parseManagementEnvelope(rawPage);
      if (!unwrapped.ok) {
        if (unwrapped.code === 'MANAGEMENT_UNAVAILABLE' || unwrapped.code === 'UNSUPPORTED_CAPABILITY') {
          return {
            status: opened.runtimeKind === 'host' ? 'host-unsupported' : 'update-required',
            runtimeKind: opened.runtimeKind,
            servers: [],
            errorCode: unwrapped.code,
          };
        }
        return { status: 'unavailable', runtimeKind: opened.runtimeKind, servers: [], errorCode: unwrapped.code };
      }
      if (
        unwrapped.management.kind !== 'page'
        || unwrapped.management.section !== 'mcp'
        || unwrapped.management.offset !== offset
      ) {
        return {
          status: 'unavailable',
          runtimeKind: opened.runtimeKind,
          servers: [],
          errorCode: 'CLOUD_SETTINGS_INVALID_RESPONSE',
        };
      }
      for (const item of unwrapped.management.items) {
        if (seenIds.has(item.id)) {
          return {
            status: 'unavailable',
            runtimeKind: opened.runtimeKind,
            servers: [],
            errorCode: 'CLOUD_SETTINGS_INVALID_RESPONSE',
          };
        }
        seenIds.add(item.id);
        allItems.push(item);
      }
      if (unwrapped.management.nextOffset === undefined) {
        const projected = projectServers(allItems);
        return {
          status: 'supported',
          runtimeKind: opened.runtimeKind,
          createAction: projected.createAction,
          servers: projected.servers,
        };
      }
      if (unwrapped.management.nextOffset <= offset) {
        return {
          status: 'unavailable',
          runtimeKind: opened.runtimeKind,
          servers: [],
          errorCode: 'CLOUD_SETTINGS_INVALID_RESPONSE',
        };
      }
      offset = unwrapped.management.nextOffset;
    }

    return {
      status: 'unavailable',
      runtimeKind: opened.runtimeKind,
      servers: [],
      errorCode: 'CLOUD_SETTINGS_INVALID_RESPONSE',
    };
  } catch (error) {
    const status = classifyRemoteMcpError(error);
    const { code } = extractErrorMeta(error);
    return { status, servers: [], ...(code ? { errorCode: code } : {}) };
  }
}

function interpretOperationResult(
  raw: unknown,
  operationId: string,
): RemoteMcpOperationOutcome | 'pending' {
  const unwrapped = parseManagementEnvelope(raw);
  if (!unwrapped.ok) {
    return { ok: false, reason: mapManagementCodeToReason(unwrapped.code), code: unwrapped.code };
  }
  if (unwrapped.management.kind !== 'operation' || unwrapped.management.operationId !== operationId) {
    return { ok: false, reason: 'failed', code: 'CLOUD_SETTINGS_INVALID_RESPONSE' };
  }
  const { phase, code } = unwrapped.management;
  if (phase === 'succeeded') return { ok: true };
  if (phase === 'running' || phase === 'waiting') return 'pending';
  if (phase === 'expired') return { ok: false, reason: 'expired', code };
  if (phase === 'unknown') return { ok: false, reason: 'unknown', code };
  return { ok: false, reason: mapManagementCodeToReason(code), code };
}

export async function runRemoteMcpAction(
  invoke: RemoteMcpInvoke,
  deviceId: string,
  actionId: string,
  values: Record<string, string>,
  options?: {
    operationId?: string;
    preSend?: () => void;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<RemoteMcpOperationOutcome> {
  const operationId = options?.operationId ?? generateRemoteMcpOperationId();
  const sleep = options?.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  let requestWritten = false;

  try {
    const raw = await invoke(
      deviceId,
      DEVICE_REMOTE_SETTINGS_CHANNEL,
      [{ op: 'command', command: { kind: 'manage', command: { operation: 'run', actionId, operationId, values } } }],
      {
        noResultCache: true,
        preSend: options?.preSend,
        onRequestWritten: () => {
          requestWritten = true;
        },
      },
    );
    const outcome = interpretOperationResult(raw, operationId);
    if (outcome !== 'pending') return outcome;
  } catch (error) {
    const classified = classifyRemoteMcpError(error);
    if (classified === 'revoked') return { ok: false, reason: 'revoked' };
    if (classified === 'update-required') return { ok: false, reason: 'unsupported' };
    if (!requestWritten) return { ok: false, reason: 'failed' };
  }

  for (const delayMs of STATUS_CONFIRM_DELAYS_MS) {
    await sleep(delayMs);
    try {
      const statusRaw = await invoke(
        deviceId,
        DEVICE_REMOTE_SETTINGS_CHANNEL,
        [{ op: 'command', command: { kind: 'manage', command: { operation: 'status', operationId } } }],
        { noResultCache: true, preSend: options?.preSend },
      );
      const outcome = interpretOperationResult(statusRaw, operationId);
      if (outcome !== 'pending') return outcome;
    } catch (error) {
      const classified = classifyRemoteMcpError(error);
      if (classified === 'revoked') return { ok: false, reason: 'revoked' };
    }
  }

  return { ok: false, reason: 'unknown' };
}

export function reconcileUnknownRemoteMcpCreate(
  snapshot: RemoteMcpDeviceSnapshot,
  baselineServerIds: ReadonlySet<string>,
  submitted: RemoteMcpCreateSubmission,
): 'created' | 'unconfirmed' {
  if (snapshot.status !== 'supported') return 'unconfirmed';
  const expectedName = submitted.name.trim();
  const expectedUrl = submitted.url.trim();
  const matched = snapshot.servers.some((server) => {
    if (baselineServerIds.has(server.serverId)) return false;
    if (server.name.trim() !== expectedName) return false;
    if (server.transport !== submitted.transport) return false;
    if (!expectedUrl || !server.url) return false;
    return server.url === expectedUrl;
  });
  return matched ? 'created' : 'unconfirmed';
}

export function mergeRemoteMcpEditDraft(
  base: RemoteMcpEditDraft,
  draft: RemoteMcpEditDraft,
  fresh: RemoteMcpEditDraft,
): { draft: RemoteMcpEditDraft; conflictingFields: RemoteMcpEditField[] } {
  const conflictingFields: RemoteMcpEditField[] = [];
  const resolveField = <K extends RemoteMcpEditField>(field: K): RemoteMcpEditDraft[K] => {
    const userChanged = draft[field] !== base[field];
    const remoteChanged = fresh[field] !== base[field];
    if (!userChanged && remoteChanged) {
      return fresh[field];
    }
    if (userChanged && remoteChanged && draft[field] !== fresh[field]) {
      conflictingFields.push(field);
      return draft[field];
    }
    return userChanged ? draft[field] : fresh[field];
  };
  return {
    draft: {
      name: resolveField('name'),
      url: resolveField('url'),
      transport: resolveField('transport'),
    },
    conflictingFields,
  };
}

export function rebindRemoteMcpEditor(
  editor: RemoteMcpEditorTarget,
  snapshot: RemoteMcpDeviceSnapshot,
  options?: { editDraft?: RemoteMcpEditDraft },
): RemoteMcpEditorRebindResult {
  if (snapshot.status === 'revoked') {
    return { status: 'close', reason: 'revoked' };
  }
  if (snapshot.status === 'host-unsupported' || snapshot.status === 'update-required') {
    return { status: 'close', reason: 'unsupported' };
  }
  if (snapshot.status !== 'supported') {
    if (editor.kind === 'manage') {
      return { status: 'close', reason: 'changed' };
    }
    return { status: 'retry-refresh', editor: { ...editor, action: null } };
  }
  if (editor.kind === 'create') {
    if (editor.createUnconfirmed) {
      return {
        status: 'retry-refresh',
        editor: { ...editor, action: null, createUnconfirmed: true },
      };
    }
    if (!snapshot.createAction) {
      return { status: 'close', reason: 'changed' };
    }
    return {
      status: 'rebound',
      editor: { ...editor, action: snapshot.createAction },
    };
  }
  const freshServer = snapshot.servers.find((item) => item.serverId === editor.server.serverId);
  if (!freshServer) {
    return { status: 'close', reason: 'changed' };
  }
  if (editor.kind === 'manage') {
    return {
      status: 'rebound',
      editor: { ...editor, server: freshServer },
    };
  }
  const freshAction = editor.kind === 'edit'
    ? freshServer.actions.edit
    : editor.kind === 'token'
      ? freshServer.actions.setToken
      : freshServer.actions.setHeader;
  if (!freshAction) {
    return { status: 'close', reason: 'changed' };
  }
  if (editor.kind === 'edit') {
    const freshDraft: RemoteMcpEditDraft = {
      name: freshServer.name,
      url: freshServer.url,
      transport: freshServer.transport,
    };
    const merged = mergeRemoteMcpEditDraft(
      editor.baseDraft,
      options?.editDraft ?? editor.baseDraft,
      freshDraft,
    );
    return {
      status: 'rebound',
      editor: {
        ...editor,
        server: freshServer,
        baseDraft: freshDraft,
        action: freshAction,
        conflictingFields: merged.conflictingFields,
      },
      mergedEditDraft: merged.draft,
    };
  }
  return {
    status: 'rebound',
    editor: { ...editor, server: freshServer, action: freshAction },
  };
}
