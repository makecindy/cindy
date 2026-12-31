import { createIpcError, isIpcError } from '../../shared/ipc-errors.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { withLocalProviderGroupAccounts, type ProviderGroupConfig } from '../../shared/providerGroup.js';
import type { ProviderShareCommand } from '../../shared/providerShare.js';
import type {
  CustodyQuotaAccount,
  CustodyQuotaBalance,
  CustodyQuotaSnapshot,
  CustodyQuotaWindow,
  ProviderShareCustodyCollaboratorPreview,
  ProviderShareCustodyItem,
  ProviderShareCustodyView,
} from '../../shared/providerShareCustody.js';
import type { ProviderShareQuotaAccount } from '../../shared/providerShareInsights.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isShareableProviderId } from './providerShareManagementRuntimeCore.js';
import {
  assertProviderShareHostReady,
  type ProviderShareHostReadinessPorts,
} from './providerShareOwnerWriteCore.js';
import type { ProviderShareQuotaReadOptions } from './providerShareQuotaAccountCore.js';

export const PROVIDER_SHARE_CUSTODY_ACTIONS = ['get-custody', 'set-custody'] as const;

export const PROVIDER_SHARE_CUSTODY_ERROR_CODES = [
  'FEATURE_DISABLED',
  'CUSTODY_STOPPED',
  'DESKTOP_DEVICE_REQUIRED',
  'PRECONDITION_FAILED',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'RATE_LIMITED',
] as const;

export type ProviderShareCustodyCommand = Extract<
  ProviderShareCommand,
  { action: typeof PROVIDER_SHARE_CUSTODY_ACTIONS[number] }
>;

export const CUSTODY_DEFAULT_CONSOLE_PATH = '/personal/provider-shares';
export const CUSTODY_QUOTA_MAX_WINDOWS = 24;
export const CUSTODY_QUOTA_MAX_ACCOUNTS = 32;
export const CUSTODY_QUOTA_MAX_BYTES = 32_768;
export const CUSTODY_QUOTA_LABEL_MAX_LENGTH = 64;
export const CUSTODY_QUOTA_INTERVAL_MS = 15 * 60_000;
export const CUSTODY_QUOTA_INITIAL_JITTER_MS = 3 * 60_000;
export const CUSTODY_QUOTA_REPEAT_JITTER_MS = 90_000;
export const CUSTODY_STARTUP_RETRY_BASE_MS = 30_000;
export const CUSTODY_STARTUP_RETRY_MAX_DELAY_MS = 10 * 60_000;
export const CUSTODY_STARTUP_RETRY_MAX_ATTEMPTS = 6;

const NEWLINE_TAB_PATTERN = /[\r\n\t]+/g;
const ZERO_WIDTH_BIDI_CONTROL_PATTERN = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const VALID_QUOTA_STATES: ReadonlySet<CustodyQuotaAccount['state']> = new Set([
  'ready',
  'unsupported',
  'unavailable',
  'offline',
  'needs-update',
  'unlimited',
]);

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isEmailLocalChar(code: number): boolean {
  return (
    isAsciiLetter(code)
    || isAsciiDigit(code)
    || code === 46
    || code === 95
    || code === 37
    || code === 43
    || code === 45
  );
}

function isEmailAtChar(code: number): boolean {
  return code === 64 || code === 65312;
}

function isEmailDotChar(code: number): boolean {
  return code === 46 || code === 65294;
}

function isEmailDomainChar(code: number): boolean {
  return isAsciiLetter(code) || isAsciiDigit(code) || code === 45 || isEmailDotChar(code);
}

function stripEmailAddresses(input: string): string {
  const length = input.length;
  const chunks: string[] = [];
  let cursor = 0;
  let index = 0;

  while (index < length) {
    if (!isEmailAtChar(input.charCodeAt(index))) {
      index += 1;
      continue;
    }
    const at = index;
    let start = at;
    while (start > cursor && isEmailLocalChar(input.charCodeAt(start - 1))) {
      start -= 1;
    }
    if (start === at) {
      index = at + 1;
      continue;
    }
    let domainEnd = at + 1;
    while (domainEnd < length && isEmailDomainChar(input.charCodeAt(domainEnd))) {
      domainEnd += 1;
    }
    let end = -1;
    let letters = 0;
    for (let pos = domainEnd - 1; pos > at; pos -= 1) {
      const code = input.charCodeAt(pos);
      if (isAsciiLetter(code)) {
        letters += 1;
      } else {
        if (isEmailDotChar(code) && letters >= 2 && pos > at + 1) {
          end = pos + 1 + letters;
          break;
        }
        letters = 0;
      }
    }
    if (end !== -1) {
      chunks.push(input.slice(cursor, start));
      cursor = end;
      index = end;
    } else {
      index = domainEnd;
    }
  }

  if (cursor === 0) return input;
  chunks.push(input.slice(cursor));
  return chunks.join('');
}

export function isProviderShareCustodyAction(action: unknown): action is ProviderShareCustodyCommand['action'] {
  return (PROVIDER_SHARE_CUSTODY_ACTIONS as readonly unknown[]).includes(action);
}

export function parseProviderShareCustodyCommand(
  value: Readonly<Record<string, unknown>>,
): ProviderShareCustodyCommand {
  switch (value.action) {
    case 'get-custody':
      if (!isShareableProviderId(value.providerId)) throwIpcError('INVALID_PARAMS', 'Invalid providerId');
      return { action: 'get-custody', providerId: value.providerId };
    case 'set-custody':
      if (!isShareableProviderId(value.providerId)) throwIpcError('INVALID_PARAMS', 'Invalid providerId');
      if (typeof value.enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'Invalid enabled flag');
      return { action: 'set-custody', providerId: value.providerId, enabled: value.enabled };
    default:
      throwIpcError('INVALID_PARAMS', 'Unknown command');
  }
}

export function sanitizeCustodyQuotaWindowLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = stripEmailAddresses(
    raw
      .replace(NEWLINE_TAB_PATTERN, ' ')
      .replace(ZERO_WIDTH_BIDI_CONTROL_PATTERN, ''),
  )
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  const truncated = Array.from(cleaned).slice(0, CUSTODY_QUOTA_LABEL_MAX_LENGTH).join('').trim();
  return truncated || null;
}

function sanitizeCustodyDeviceName(raw: string | null | undefined): string {
  const cleaned = typeof raw === 'string'
    ? Array.from(
        raw
          .replace(NEWLINE_TAB_PATTERN, ' ')
          .replace(ZERO_WIDTH_BIDI_CONTROL_PATTERN, '')
          .replace(/\s+/g, ' ')
          .trim(),
      )
        .slice(0, 128)
        .join('')
        .trim()
    : '';
  return cleaned || 'Cindy';
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function sanitizeQuotaWindow(raw: ProviderShareQuotaAccount['windows'][number]): CustodyQuotaWindow | null {
  if (raw.kind !== 'session' && raw.kind !== 'week' && raw.kind !== 'scoped') return null;
  if (typeof raw.remainingPercent !== 'number' || !Number.isFinite(raw.remainingPercent)) return null;
  return {
    kind: raw.kind,
    label: sanitizeCustodyQuotaWindowLabel(raw.label),
    remainingPercent: Math.max(0, Math.min(100, raw.remainingPercent)),
    resetsAt: finiteNumberOrNull(raw.resetsAt),
    windowMinutes: finiteNumberOrNull(raw.windowMinutes),
  };
}

function sanitizeQuotaBalance(raw: ProviderShareQuotaAccount['balance']): CustodyQuotaBalance | null {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.remaining !== 'number' || !Number.isFinite(raw.remaining)) return null;
  if (raw.currency !== 'USD' && raw.currency !== 'CNY') return null;
  return {
    remaining: raw.remaining,
    total: finiteNumberOrNull(raw.total),
    currency: raw.currency,
    resetsAt: finiteNumberOrNull(raw.resetsAt),
  };
}

function sanitizeQuotaAccount(raw: ProviderShareQuotaAccount): CustodyQuotaAccount {
  const state: CustodyQuotaAccount['state'] = VALID_QUOTA_STATES.has(raw.state) ? raw.state : 'unavailable';
  const windows: CustodyQuotaWindow[] = [];
  if (Array.isArray(raw.windows)) {
    for (const entry of raw.windows) {
      if (windows.length >= CUSTODY_QUOTA_MAX_WINDOWS) break;
      const sanitized = sanitizeQuotaWindow(entry);
      if (sanitized) windows.push(sanitized);
    }
  }
  return {
    state,
    updatedAt: finiteNumberOrNull(raw.updatedAt),
    windows,
    balance: sanitizeQuotaBalance(raw.balance),
  };
}

export function buildCustodyQuotaSnapshot(
  rawAccounts: readonly ProviderShareQuotaAccount[],
  options: { group: boolean; maxBytes?: number },
): CustodyQuotaSnapshot {
  const totalAccounts = rawAccounts.length;
  const maxBytes = options.maxBytes ?? CUSTODY_QUOTA_MAX_BYTES;
  const capped = rawAccounts.slice(0, CUSTODY_QUOTA_MAX_ACCOUNTS).map(sanitizeQuotaAccount);
  const partial = options.group || capped.length < totalAccounts;
  const snapshot: CustodyQuotaSnapshot = {
    version: 1,
    group: options.group,
    partial,
    totalAccounts,
    accounts: capped,
  };
  while (snapshot.accounts.length > 0 && Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > maxBytes) {
    snapshot.accounts.pop();
    snapshot.partial = true;
  }
  return snapshot;
}

function errorRecord(error: unknown): {
  status?: number;
  code?: string;
  name?: string;
  message?: string;
  retryAt?: number;
} {
  if (!error || typeof error !== 'object') return {};
  const row = error as {
    status?: unknown;
    statusCode?: unknown;
    httpStatus?: unknown;
    code?: unknown;
    errorCode?: unknown;
    name?: unknown;
    message?: unknown;
    retryAt?: unknown;
  };
  const status = typeof row.statusCode === 'number'
    ? row.statusCode
    : typeof row.status === 'number'
      ? row.status
      : typeof row.httpStatus === 'number'
        ? row.httpStatus
        : undefined;
  const code = typeof row.code === 'string'
    ? row.code
    : typeof row.errorCode === 'string'
      ? row.errorCode
      : undefined;
  return {
    status,
    code,
    name: typeof row.name === 'string' ? row.name : undefined,
    message: typeof row.message === 'string' ? row.message : undefined,
    retryAt: typeof row.retryAt === 'number' && Number.isFinite(row.retryAt) ? row.retryAt : undefined,
  };
}

export function isCustodyStoppedError(error: unknown): boolean {
  const info = errorRecord(error);
  if (info.code === 'CUSTODY_STOPPED') return true;
  if (info.status === 409 && typeof info.message === 'string' && info.message.includes('CUSTODY_STOPPED')) return true;
  return false;
}

export function mapCustodyServerError(error: unknown): Error {
  const info = errorRecord(error);
  if (isIpcError(error) && info.name !== 'ServerApiError' && info.status === undefined) {
    return error;
  }
  if (isCustodyStoppedError(error)) {
    return createIpcError('PRECONDITION_FAILED', 'CUSTODY_STOPPED');
  }
  if (info.code === 'DESKTOP_DEVICE_REQUIRED') {
    return createIpcError('PROVIDER_SHARE_NOT_HOST_DEVICE', 'DESKTOP_DEVICE_REQUIRED');
  }
  if (info.code === 'FEATURE_DISABLED') {
    return createIpcError('SHARE_UNAVAILABLE', 'FEATURE_DISABLED');
  }
  if (info.code === 'RATE_LIMITED' || info.status === 429) {
    const ipc = createIpcError('PRECONDITION_FAILED', 'RATE_LIMITED');
    Object.assign(ipc, { statusCode: 429, ...(info.retryAt !== undefined ? { retryAt: info.retryAt } : {}) });
    return ipc;
  }
  if (info.code === 'UNAUTHORIZED' || info.code === 'FORBIDDEN' || info.status === 401 || info.status === 403) {
    return createIpcError('PERMISSION_DENIED', 'CUSTODY_FORBIDDEN');
  }
  if (
    info.code === 'NETWORK_ERROR'
    || info.name === 'TimeoutError'
    || info.name === 'AbortError'
    || (info.status !== undefined && info.status >= 500)
  ) {
    return createIpcError('SHARE_READ_FAILED', 'CUSTODY_UNAVAILABLE');
  }
  return createIpcError('SHARE_READ_FAILED', 'CUSTODY_REQUEST_FAILED');
}

function parseCollaboratorPreview(raw: unknown): ProviderShareCustodyCollaboratorPreview[] {
  if (!Array.isArray(raw)) return [];
  const list: ProviderShareCustodyCollaboratorPreview[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    if (typeof row.membershipId !== 'string' || !row.membershipId) continue;
    if (typeof row.displayName !== 'string' || !row.displayName) continue;
    list.push({
      membershipId: row.membershipId,
      displayName: row.displayName,
      departmentName: typeof row.departmentName === 'string' && row.departmentName ? row.departmentName : null,
    });
  }
  return list;
}

function parseCustodyItem(raw: unknown): ProviderShareCustodyItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  if (
    typeof row.custodyId !== 'string' || !row.custodyId
    || typeof row.providerId !== 'string' || !row.providerId
    || typeof row.providerLabel !== 'string'
    || typeof row.deviceLinkShareId !== 'string' || !row.deviceLinkShareId
    || typeof row.status !== 'string' || !row.status
  ) {
    return null;
  }
  const status: 'active' | 'stopped' = row.status === 'active' ? 'active' : 'stopped';
  const collaboratorsCount = typeof row.collaboratorsCount === 'number' && Number.isFinite(row.collaboratorsCount) && row.collaboratorsCount >= 0
    ? Math.floor(row.collaboratorsCount)
    : 0;
  return {
    custodyId: row.custodyId,
    providerId: row.providerId,
    providerLabel: row.providerLabel,
    deviceLinkShareId: row.deviceLinkShareId,
    status,
    everHosted: true,
    collaboratorsCount,
    collaboratorPreview: parseCollaboratorPreview(row.collaboratorPreview),
    updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : new Date(0).toISOString(),
  };
}

export interface CustodyListResponse {
  enabled: boolean;
  consoleUrlPath: string;
  items: ProviderShareCustodyItem[];
}

export function parseCustodyListResponse(raw: unknown): CustodyListResponse {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw createIpcError('SHARE_READ_FAILED', 'INVALID_CUSTODY_RESPONSE');
  }
  const row = raw as Record<string, unknown>;
  if (typeof row.enabled !== 'boolean') {
    throw createIpcError('SHARE_READ_FAILED', 'INVALID_CUSTODY_RESPONSE');
  }
  const enabled = row.enabled;
  const consoleUrlPath = typeof row.consoleUrlPath === 'string' && row.consoleUrlPath.startsWith('/')
    ? row.consoleUrlPath
    : CUSTODY_DEFAULT_CONSOLE_PATH;
  if (!enabled) {
    return { enabled: false, consoleUrlPath, items: [] };
  }
  if (!Array.isArray(row.items)) {
    throw createIpcError('SHARE_READ_FAILED', 'INVALID_CUSTODY_RESPONSE');
  }
  const items: ProviderShareCustodyItem[] = [];
  for (const entry of row.items) {
    const parsed = parseCustodyItem(entry);
    if (!parsed) throw createIpcError('SHARE_READ_FAILED', 'INVALID_CUSTODY_RESPONSE');
    items.push(parsed);
  }
  return { enabled: true, consoleUrlPath, items };
}

export function resolveLocalCustodyGroupMemberProviderIds(
  providerId: string,
  readGroup: (providerId: string) => ProviderGroupConfig | null,
): readonly string[] | null {
  if (pluginEngineKeyFromProviderId(providerId)) return null;
  const group = readGroup(providerId);
  if (!group) return null;
  return withLocalProviderGroupAccounts(group, providerId)
    .members
    .filter((member) => member.kind === 'local')
    .map((member) => member.providerId);
}

export interface ProviderShareCustodyPorts {
  isOrgMember(): boolean;
  isBoundaryPending?(): boolean;
  legacyAllowed?(): boolean;
  scopeKey(): string;
  readiness: ProviderShareHostReadinessPorts;
  deviceName(): string;
  fetchCustodyList(): Promise<unknown>;
  putCustody(body: {
    providerId: string;
    enabled: boolean;
    providerLabel?: string;
    deviceName?: string;
  }): Promise<unknown>;
  putQuota(custodyId: string, snapshot: CustodyQuotaSnapshot): Promise<unknown>;
  readLocalQuotaAccounts(
    providerId: string,
    options?: ProviderShareQuotaReadOptions,
  ): Promise<ProviderShareQuotaAccount[]>;
  readLocalGroupMemberProviderIds?(providerId: string): readonly string[] | null;
  isProviderGroup?(providerId: string): boolean;
  resolveConsoleUrl(consoleUrlPath: string): Promise<string | null>;
  markShareHostActive(): void;
  refreshShareHost(reason: string): Promise<void>;
  ownedChanged(): void;
  random?(): number;
  scheduleTimer?(fn: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  cancelTimer?(handle: ReturnType<typeof setTimeout>): void;
  logWarn?(message: string, meta?: Record<string, unknown>): void;
}

export interface ProviderShareCustodyService {
  start(): void;
  stop(): void;
  ensureLoaded(): Promise<void>;
  shouldForceV1(providerId: string, assertCurrent?: () => void): Promise<boolean>;
  isEverHosted(providerId: string): boolean;
  recordActivity(providerIdOrEngineKey: string): void;
  getCustody(providerId: string, assertCurrent?: () => void): Promise<ProviderShareCustodyView>;
  setCustody(providerId: string, enabled: boolean, assertCurrent?: () => void): Promise<ProviderShareCustodyView>;
  reportQuotaNow(providerId: string, options?: { forceActive?: boolean }): Promise<boolean>;
}

export function createProviderShareCustodyService(
  ports: ProviderShareCustodyPorts,
): ProviderShareCustodyService {
  const random = ports.random ?? Math.random;
  const scheduleTimer = ports.scheduleTimer ?? ((fn, delayMs) => {
    const handle = setTimeout(fn, delayMs);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  });
  const cancelTimer = ports.cancelTimer ?? ((handle) => clearTimeout(handle));
  const legacyAllowed = () => ports.legacyAllowed?.() !== false;
  const boundaryPending = () => ports.isBoundaryPending?.() === true;

  let activeScope: string | null = null;
  let epoch = 0;
  let writeVersion = 0;
  let stopped = false;
  let loaded = false;
  let featureEnabled = false;
  let consoleUrlPath = CUSTODY_DEFAULT_CONSOLE_PATH;
  const items = new Map<string, ProviderShareCustodyItem>();
  let loadFlight: Promise<void> | null = null;
  let startupDiscoverySeq = 0;
  let startupDiscoveryId: number | null = null;
  let startupRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let startupRetryAttempts = 0;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const reporting = new Set<string>();
  const activitySeq = new Map<string, number>();
  const reportedActivitySeq = new Map<string, number>();

  function cancelStartupRetryTimer(): void {
    if (startupRetryTimer !== null) {
      cancelTimer(startupRetryTimer);
      startupRetryTimer = null;
    }
  }

  function cancelProviderTimer(providerId: string): void {
    const existing = timers.get(providerId);
    if (existing !== undefined) {
      cancelTimer(existing);
      timers.delete(providerId);
    }
  }

  function clearAllTimers(): void {
    cancelStartupRetryTimer();
    for (const handle of timers.values()) {
      cancelTimer(handle);
    }
    timers.clear();
  }

  function resetForScope(nextScope: string | null): void {
    epoch += 1;
    writeVersion += 1;
    clearAllTimers();
    startupRetryAttempts = 0;
    activeScope = nextScope;
    loaded = false;
    featureEnabled = false;
    consoleUrlPath = CUSTODY_DEFAULT_CONSOLE_PATH;
    items.clear();
    loadFlight = null;
    startupDiscoveryId = null;
    reporting.clear();
    activitySeq.clear();
    reportedActivitySeq.clear();
  }

  function isRetryableStartupError(error: unknown): boolean {
    const info = errorRecord(error);
    if (info.code === 'SHARE_READ_FAILED' && info.message?.includes('CUSTODY_UNAVAILABLE')) return true;
    if (info.code === 'PRECONDITION_FAILED' && (info.status === 429 || info.message?.includes('RATE_LIMITED'))) return true;
    return false;
  }

  function nextStartupRetryDelayMs(attempt: number, retryAt?: number): number {
    const exp = Math.min(
      CUSTODY_STARTUP_RETRY_MAX_DELAY_MS,
      CUSTODY_STARTUP_RETRY_BASE_MS * (2 ** Math.max(0, attempt - 1)),
    );
    const r = Math.max(0, Math.min(1, random()));
    const jitter = Math.round((r * 2 - 1) * (exp * 0.2));
    const backoffMs = Math.max(5_000, Math.min(CUSTODY_STARTUP_RETRY_MAX_DELAY_MS, exp + jitter));
    if (retryAt !== undefined) {
      const waitMs = Math.ceil(retryAt - Date.now());
      if (waitMs > backoffMs) {
        return Math.min(30 * 60_000, waitMs);
      }
    }
    return backoffMs;
  }

  function scheduleStartupRetry(opEpoch: number, opScope: string, retryAt?: number): void {
    if (stopped || loaded || epoch !== opEpoch || activeScope !== opScope || ports.scopeKey() !== opScope) return;
    if (boundaryPending() || !ports.isOrgMember()) return;
    if (startupRetryAttempts >= CUSTODY_STARTUP_RETRY_MAX_ATTEMPTS) return;
    cancelStartupRetryTimer();
    startupRetryAttempts += 1;
    const delayMs = nextStartupRetryDelayMs(startupRetryAttempts, retryAt);
    const handle = scheduleTimer(() => {
      if (startupRetryTimer === handle) startupRetryTimer = null;
      if (stopped || loaded || epoch !== opEpoch || activeScope !== opScope || ports.scopeKey() !== opScope) return;
      if (boundaryPending() || !ports.isOrgMember()) return;
      runStartupDiscovery(opEpoch, opScope);
    }, delayMs);
    startupRetryTimer = handle;
  }

  function runStartupDiscovery(opEpoch: number, opScope: string): void {
    if (stopped || loaded || epoch !== opEpoch || activeScope !== opScope || ports.scopeKey() !== opScope) return;
    if (boundaryPending() || !ports.isOrgMember()) return;
    if (startupDiscoveryId !== null) return;
    cancelStartupRetryTimer();
    const discoveryId = ++startupDiscoverySeq;
    startupDiscoveryId = discoveryId;
    void (async () => {
      try {
        await refreshList();
      } catch (error: unknown) {
        if (epoch === opEpoch && startupDiscoveryId === discoveryId) {
          startupDiscoveryId = null;
        }
        const info = errorRecord(error);
        ports.logWarn?.('provider share custody startup sync failed', {
          code: info.code ?? 'SYNC_FAILED',
        });
        if (isRetryableStartupError(error)) {
          scheduleStartupRetry(opEpoch, opScope, info.retryAt);
        }
        return;
      }
      if (epoch === opEpoch && startupDiscoveryId === discoveryId) {
        startupDiscoveryId = null;
      }
    })();
  }

  function scheduleBackfillAfterWrite(opEpoch: number, opScope: string): void {
    if (stopped || loaded || epoch !== opEpoch || activeScope !== opScope || ports.scopeKey() !== opScope) return;
    if (boundaryPending() || !ports.isOrgMember()) return;
    if (startupDiscoveryId === null) {
      startupRetryAttempts = 0;
    }
    runStartupDiscovery(opEpoch, opScope);
  }

  function syncScope(): string {
    const current = ports.scopeKey();
    if (activeScope !== current) resetForScope(current);
    return current;
  }

  function nextDelayMs(initial: boolean): number {
    const r = Math.max(0, Math.min(1, random()));
    if (initial) return Math.round(r * CUSTODY_QUOTA_INITIAL_JITTER_MS);
    const jitter = Math.round((r * 2 - 1) * CUSTODY_QUOTA_REPEAT_JITTER_MS);
    return Math.max(60_000, CUSTODY_QUOTA_INTERVAL_MS + jitter);
  }

  function scheduleQuotaReport(providerId: string, initial: boolean): void {
    if (stopped) return;
    cancelProviderTimer(providerId);
    const opEpoch = epoch;
    const opScope = activeScope;
    const delayMs = nextDelayMs(initial);
    const handle = scheduleTimer(() => {
      if (timers.get(providerId) === handle) timers.delete(providerId);
      if (stopped || epoch !== opEpoch || activeScope !== opScope || ports.scopeKey() !== opScope) return;
      const current = items.get(providerId);
      if (!featureEnabled || !current || current.status !== 'active') return;
      void reportQuotaNow(providerId).finally(() => {
        if (stopped || epoch !== opEpoch || activeScope !== opScope || ports.scopeKey() !== opScope) return;
        const latest = items.get(providerId);
        if (featureEnabled && latest?.status === 'active') {
          scheduleQuotaReport(providerId, false);
        }
      });
    }, delayMs);
    timers.set(providerId, handle);
  }

  function reconcileTimers(): void {
    if (stopped) {
      clearAllTimers();
      return;
    }
    const activeProviders = new Set<string>();
    if (featureEnabled) {
      for (const item of items.values()) {
        if (item.status === 'active') activeProviders.add(item.providerId);
      }
    }
    for (const providerId of [...timers.keys()]) {
      if (!activeProviders.has(providerId)) cancelProviderTimer(providerId);
    }
    for (const providerId of activeProviders) {
      if (!timers.has(providerId)) scheduleQuotaReport(providerId, true);
    }
  }

  async function refreshList(): Promise<void> {
    if (boundaryPending()) {
      throw createIpcError('PRECONDITION_FAILED', 'Account transition in progress');
    }
    if (!ports.isOrgMember()) {
      resetForScope(ports.scopeKey());
      return;
    }
    const opScope = syncScope();
    if (loadFlight) return loadFlight;
    const opEpoch = epoch;
    const startWriteVersion = writeVersion;
    let shouldRefetch = false;
    const flight = (async () => {
      let raw: unknown;
      try {
        raw = await ports.fetchCustodyList();
      } catch (error) {
        if (errorRecord(error).status === 404) {
          if (stopped || epoch !== opEpoch || activeScope !== opScope || ports.scopeKey() !== opScope || boundaryPending() || !ports.isOrgMember()) {
            return;
          }
          if (writeVersion !== startWriteVersion) {
            shouldRefetch = true;
            return;
          }
          featureEnabled = false;
          consoleUrlPath = CUSTODY_DEFAULT_CONSOLE_PATH;
          items.clear();
          loaded = true;
          cancelStartupRetryTimer();
          startupRetryAttempts = 0;
          reconcileTimers();
          return;
        }
        throw mapCustodyServerError(error);
      }
      if (stopped || epoch !== opEpoch || activeScope !== opScope || ports.scopeKey() !== opScope || boundaryPending() || !ports.isOrgMember()) {
        return;
      }
      if (writeVersion !== startWriteVersion) {
        shouldRefetch = true;
        return;
      }
      const parsed = parseCustodyListResponse(raw);
      featureEnabled = parsed.enabled;
      consoleUrlPath = parsed.consoleUrlPath;
      items.clear();
      if (parsed.enabled) {
        for (const item of parsed.items) {
          items.set(item.providerId, item);
        }
      }
      loaded = true;
      cancelStartupRetryTimer();
      startupRetryAttempts = 0;
      reconcileTimers();
    })();
    loadFlight = flight;
    try {
      await flight;
    } finally {
      if (epoch === opEpoch && loadFlight === flight) {
        loadFlight = null;
      }
    }
    if (shouldRefetch && !stopped && epoch === opEpoch && activeScope === opScope && ports.scopeKey() === opScope && !boundaryPending() && ports.isOrgMember()) {
      await refreshList();
    }
  }

  function resolveLocalGroupMembers(providerId: string): { isGroup: boolean; memberProviderIds: string[] } {
    if (ports.readLocalGroupMemberProviderIds) {
      const members = ports.readLocalGroupMemberProviderIds(providerId);
      if (members !== null) {
        const unique = [...new Set(members.filter((id) => typeof id === 'string' && id.length > 0))];
        return { isGroup: true, memberProviderIds: unique.length > 0 ? unique : [providerId] };
      }
      return { isGroup: false, memberProviderIds: [providerId] };
    }
    const isGroup = ports.isProviderGroup?.(providerId) === true;
    return { isGroup, memberProviderIds: [providerId] };
  }

  function combinedActivitySeq(providerIds: readonly string[]): number {
    const keys = new Set<string>();
    for (const providerId of providerIds) {
      keys.add(providerId);
      const pluginKey = pluginEngineKeyFromProviderId(providerId);
      if (pluginKey) {
        const tilde = pluginKey.indexOf('~');
        keys.add(tilde > 0 ? pluginKey.slice(0, tilde) : pluginKey);
      }
    }
    let total = 0;
    for (const key of keys) {
      total += activitySeq.get(key) ?? 0;
    }
    return total;
  }

  async function reportQuotaNow(
    providerId: string,
    options?: { forceActive?: boolean },
  ): Promise<boolean> {
    if (stopped || boundaryPending() || !ports.isOrgMember()) return false;
    const opScope = syncScope();
    const opEpoch = epoch;
    const item = items.get(providerId);
    if (!featureEnabled || !item || item.status !== 'active') return false;
    if (reporting.has(providerId)) return false;
    reporting.add(providerId);
    try {
      const { isGroup, memberProviderIds } = resolveLocalGroupMembers(providerId);
      const capturedSeq = combinedActivitySeq([providerId, ...memberProviderIds]);
      const lastReportedSeq = reportedActivitySeq.get(providerId) ?? 0;
      const cacheOnly = options?.forceActive === true ? false : capturedSeq <= lastReportedSeq;
      const batches = await Promise.all(
        memberProviderIds.map((memberProviderId) => ports.readLocalQuotaAccounts(memberProviderId, { cacheOnly })),
      );
      const rawAccounts = batches.flat();
      if (stopped || epoch !== opEpoch || activeScope !== opScope || ports.scopeKey() !== opScope || boundaryPending() || !ports.isOrgMember()) {
        return false;
      }
      const latestItem = items.get(providerId);
      if (!featureEnabled || !latestItem || latestItem.status !== 'active' || latestItem.custodyId !== item.custodyId) {
        return false;
      }
      const snapshot = buildCustodyQuotaSnapshot(rawAccounts, { group: isGroup });
      if (cacheOnly && (snapshot.accounts.length === 0 || snapshot.accounts.every((account) => account.state === 'unavailable'))) {
        return false;
      }
      await ports.putQuota(item.custodyId, snapshot);
      if (stopped || epoch !== opEpoch || activeScope !== opScope || ports.scopeKey() !== opScope) return false;
      const prev = reportedActivitySeq.get(providerId) ?? 0;
      if (capturedSeq > prev) reportedActivitySeq.set(providerId, capturedSeq);
      return true;
    } catch (error) {
      if (stopped || epoch !== opEpoch || activeScope !== opScope || ports.scopeKey() !== opScope) return false;
      if (isCustodyStoppedError(error)) {
        const current = items.get(providerId);
        if (current && current.custodyId === item.custodyId) {
          items.set(providerId, {
            ...current,
            status: 'stopped',
            collaboratorsCount: 0,
            collaboratorPreview: [],
          });
        }
        cancelProviderTimer(providerId);
        ports.ownedChanged();
        return false;
      }
      ports.logWarn?.('provider share custody quota report failed', {
        providerId,
        code: errorRecord(error).code ?? 'REPORT_FAILED',
      });
      return false;
    } finally {
      if (epoch === opEpoch) {
        reporting.delete(providerId);
      }
    }
  }

  function recordActivity(providerIdOrEngineKey: string): void {
    if (!providerIdOrEngineKey) return;
    activitySeq.set(providerIdOrEngineKey, (activitySeq.get(providerIdOrEngineKey) ?? 0) + 1);
  }

  async function buildView(providerId: string): Promise<ProviderShareCustodyView> {
    const canUseLegacy = legacyAllowed();
    if (!featureEnabled) {
      return {
        enabled: false,
        legacyAllowed: canUseLegacy,
        consoleUrl: null,
        consoleUrlPath,
        item: null,
      };
    }
    const path = consoleUrlPath;
    const item = items.get(providerId) ?? null;
    const consoleUrl = await ports.resolveConsoleUrl(path).catch(() => null);
    return {
      enabled: true,
      legacyAllowed: canUseLegacy,
      consoleUrl,
      consoleUrlPath: path,
      item,
    };
  }

  async function ensureLoaded(): Promise<void> {
    if (boundaryPending()) {
      throw createIpcError('PRECONDITION_FAILED', 'Account transition in progress');
    }
    if (!ports.isOrgMember()) return;
    syncScope();
    if (loaded) return;
    await refreshList();
    if (!loaded) {
      throw createIpcError('SHARE_READ_FAILED', 'CUSTODY_UNAVAILABLE');
    }
  }

  return {
    start() {
      stopped = false;
      const scope = ports.scopeKey();
      resetForScope(scope);
      if (boundaryPending() || !ports.isOrgMember()) return;
      runStartupDiscovery(epoch, scope);
    },

    stop() {
      stopped = true;
      resetForScope(null);
    },

    ensureLoaded,

    async shouldForceV1(providerId, assertCurrent = () => undefined) {
      assertCurrent();
      if (boundaryPending()) {
        throw createIpcError('PRECONDITION_FAILED', 'Account transition in progress');
      }
      if (!ports.isOrgMember()) return false;
      if (activeScope === ports.scopeKey() && items.get(providerId)?.everHosted === true) {
        return true;
      }
      await ensureLoaded();
      assertCurrent();
      if (activeScope !== ports.scopeKey() || !loaded) {
        throw createIpcError('SHARE_READ_FAILED', 'CUSTODY_UNAVAILABLE');
      }
      return items.get(providerId)?.everHosted === true;
    },

    isEverHosted(providerId: string): boolean {
      if (boundaryPending() || !ports.isOrgMember()) return false;
      if (activeScope !== ports.scopeKey()) return false;
      return items.get(providerId)?.everHosted === true;
    },

    recordActivity,

    async getCustody(providerId, assertCurrent = () => undefined) {
      assertCurrent();
      if (boundaryPending()) {
        throw createIpcError('PRECONDITION_FAILED', 'Account transition in progress');
      }
      if (!ports.isOrgMember()) {
        return {
          enabled: false,
          legacyAllowed: legacyAllowed(),
          consoleUrl: null,
          consoleUrlPath: CUSTODY_DEFAULT_CONSOLE_PATH,
          item: null,
        };
      }
      await refreshList();
      assertCurrent();
      return buildView(providerId);
    },

    async setCustody(providerId, enable, assertCurrent = () => undefined) {
      assertCurrent();
      if (boundaryPending()) {
        throw createIpcError('PRECONDITION_FAILED', 'Account transition in progress');
      }
      if (!ports.isOrgMember()) {
        throwIpcError('PRECONDITION_FAILED', 'Enterprise custody requires an organization account');
      }
      const opScope = syncScope();
      const opEpoch = epoch;
      if (enable) {
        const ready = await assertProviderShareHostReady(providerId, ports.readiness, assertCurrent);
        if (!legacyAllowed()) {
          throwIpcError('REMOTE_AGENT_SHARE_LEGACY_DISABLED', 'PROVIDER_SHARE_CUSTODY_LEGACY_DISABLED');
        }
        writeVersion += 1;
        let raw: unknown;
        try {
          raw = await ports.putCustody({
            providerId: ready.providerId,
            enabled: true,
            providerLabel: ready.providerLabel,
            deviceName: sanitizeCustodyDeviceName(ports.deviceName()),
          });
        } catch (error) {
          if (epoch === opEpoch && activeScope === opScope) {
            writeVersion += 1;
            loaded = false;
          }
          throw mapCustodyServerError(error);
        }
        assertCurrent();
        if (epoch !== opEpoch || activeScope !== opScope || ports.scopeKey() !== opScope) {
          throwIpcError('PRECONDITION_FAILED', 'Provider share custody scope changed');
        }
        writeVersion += 1;
        const item = parseCustodyItem((raw as { item?: unknown } | null)?.item);
        if (!item) {
          loaded = false;
          throwIpcError('INTERNAL', 'Invalid custody response');
        }
        featureEnabled = true;
        items.set(providerId, item);
        ports.markShareHostActive();
        void ports.refreshShareHost('custody');
        ports.ownedChanged();
        scheduleQuotaReport(providerId, false);
        void reportQuotaNow(providerId, { forceActive: true });
        const view = await buildView(providerId);
        scheduleBackfillAfterWrite(opEpoch, opScope);
        return view;
      }

      writeVersion += 1;
      let raw: unknown;
      try {
        raw = await ports.putCustody({ providerId, enabled: false });
      } catch (error) {
        if (epoch === opEpoch && activeScope === opScope) {
          writeVersion += 1;
          loaded = false;
        }
        throw mapCustodyServerError(error);
      }
      assertCurrent();
      if (epoch !== opEpoch || activeScope !== opScope || ports.scopeKey() !== opScope) {
        throwIpcError('PRECONDITION_FAILED', 'Provider share custody scope changed');
      }
      writeVersion += 1;
      cancelProviderTimer(providerId);
      const parsedItem = parseCustodyItem((raw as { item?: unknown } | null)?.item);
      if (parsedItem) {
        featureEnabled = true;
        items.set(providerId, parsedItem);
      } else {
        const existing = items.get(providerId);
        if (existing) {
          items.set(providerId, {
            ...existing,
            status: 'stopped',
            collaboratorsCount: 0,
            collaboratorPreview: [],
          });
        }
      }
      ports.ownedChanged();
      const view = await buildView(providerId);
      scheduleBackfillAfterWrite(opEpoch, opScope);
      return view;
    },

    reportQuotaNow,
  };
}

export async function executeProviderShareCustodyCommand(
  command: ProviderShareCustodyCommand,
  service: Pick<ProviderShareCustodyService, 'getCustody' | 'setCustody'>,
  assertCurrent: () => void,
): Promise<ProviderShareCustodyView> {
  if (command.action === 'get-custody') {
    return service.getCustody(command.providerId, assertCurrent);
  }
  return service.setCustody(command.providerId, command.enabled, assertCurrent);
}
