import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  activeOwnerScopeKey,
  dataOwnerStorageKey,
  getActiveAppSession,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
  type AppSessionMode,
} from '../appSessionState.js';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';
import { isChatEmbeddingOwnerStampCurrent, parseChatEmbeddingOwnerStamp } from './chat-embedding-owner-stamp.js';
import { rethrowChatEmbeddingPersistError } from './chat-embedding-persist-error.js';
import { desktopMakerLogger } from './logger-adapter.js';
import {
  createOverrideSettingsFile,
  type OverrideSettingsCommitOptions,
  type OverrideSettingsMutation,
  type OverrideSettingsState,
} from './override-settings-file.js';

import { inspectSettingsJson } from './inspect-settings-json.js';
import { inspectSettingsFile, isSettingBoolean, validateOptionalSettingsFields, type SettingsFileInspection } from './settings-inspection.js';

const log = desktopMakerLogger.child('chat-embedding-settings-store');

export function inspectChatEmbeddingSettings(options: {
  ownerRoot: string;
  userDataPath: string;
  context: ChatEmbeddingDefaultContext;
}): SettingsFileInspection<ChatEmbeddingSettings> {
  const defaults = { enabled: resolveChatEmbeddingDefault(options.context) };
  const result = inspectSettingsFile({
    filePath: () => path.join(options.ownerRoot, SETTINGS_FILE), defaults, normalize,
    maxBytes: MAX_SETTINGS_BYTES,
    validate: (raw) => {
      validateOptionalSettingsFields(raw, { enabled: isSettingBoolean });
      if (!Object.hasOwn(raw, 'enabled')) throw new Error('Invalid setting');
    },
  });
  if (result.status !== 'ready' || result.sources.enabled === 'override') return result;
  if (options.context.mode !== 'cloud' || !options.context.isAuthenticated || !options.context.userId) return result;
  const claim = inspectSettingsJson(path.join(options.userDataPath, LEGACY_CLAIM_FILE), (raw) => raw, MAX_SETTINGS_BYTES);
  if (claim.status !== 'ready') return claim;
  if (!claim.missing) {
    if (claim.raw.version !== 1 || typeof claim.raw.ownerKey !== 'string' || typeof claim.raw.complete !== 'boolean') {
      return { status: 'unreadable' };
    }
    if (claim.raw.ownerKey !== dataOwnerStorageKey(options.context.userId) || claim.raw.complete) return result;
  }
  const legacy = inspectSettingsJson(path.join(options.userDataPath, SETTINGS_FILE), (raw) => {
    validateOptionalSettingsFields(raw, { enabled: isSettingBoolean });
    return raw;
  }, MAX_SETTINGS_BYTES);
  if (legacy.status !== 'ready') return legacy;
  if (legacy.missing || legacy.raw.enabled !== false) return result;
  if (claim.missing) return { status: 'migrationPending' };
  return { status: 'ready', value: { enabled: false }, sources: { enabled: 'override' } };
}
const SETTINGS_FILE = 'chat-embedding-settings.json';
const LEGACY_CLAIM_FILE = '.chat-embedding-settings-owner-claim-v1.json';
const MAX_SETTINGS_BYTES = 1_024;
const STORAGE_DEFAULTS: ChatEmbeddingSettings = { enabled: false };

export interface ChatEmbeddingSettings {
  enabled: boolean;
}

export interface ChatEmbeddingDefaultContext {
  mode: AppSessionMode;
  isAuthenticated: boolean;
  userId: string | null;
  membershipKind: 'personal' | 'org' | null;
}

interface LegacyClaimMarker {
  version: 1;
  ownerKey: string;
  complete: boolean;
}

type LegacyClaimRead =
  { kind: 'valid'; marker: LegacyClaimMarker } | { kind: 'missing' } | { kind: 'blocked' };

type LegacyChoiceRead = 'missing' | 'disabled' | 'not-disabled' | 'blocked';

export function resolveChatEmbeddingDefault(context: ChatEmbeddingDefaultContext): boolean {
  return context.mode === 'cloud' && context.isAuthenticated && context.membershipKind === 'org';
}

function settingsFilePath(): string {
  return ownerScopedUserDataPath(SETTINGS_FILE);
}

function normalize(raw: unknown): ChatEmbeddingSettings {
  if (!raw || typeof raw !== 'object') return { ...STORAGE_DEFAULTS };
  return {
    enabled:
      typeof (raw as { enabled?: unknown }).enabled === 'boolean'
        ? (raw as { enabled: boolean }).enabled
        : STORAGE_DEFAULTS.enabled,
  };
}

export interface ChatEmbeddingSettingsStorePorts {
  readonly userDataDir: () => string;
  readonly hasExclusiveSharedLegacyUserDataAccess: () => boolean;
}

export type ChatEmbeddingSettingsStore = ReturnType<typeof createChatEmbeddingSettingsStore>;

export function createChatEmbeddingSettingsStore(ports: ChatEmbeddingSettingsStorePorts) {
const { hasExclusiveSharedLegacyUserDataAccess } = ports;
const legacySettingsFilePath = () => path.join(ports.userDataDir(), SETTINGS_FILE);
const legacyClaimFilePath = () => path.join(ports.userDataDir(), LEGACY_CLAIM_FILE);

const store = createOverrideSettingsFile<ChatEmbeddingSettings>({
  filePath: settingsFilePath,
  defaults: STORAGE_DEFAULTS,
  normalize,
  validateOverrides: raw => validateOptionalSettingsFields(raw, { enabled: isSettingBoolean }),
  log,
  label: 'chat embedding',
  scopeKey: activeOwnerScopeKey,
  maxBytes: MAX_SETTINGS_BYTES,
  preserveUnreadableFile: true,
});

function readLegacyClaim(): LegacyClaimRead {
  try {
    const bytes = readBoundedFileNoFollowSync(legacyClaimFilePath(), MAX_SETTINGS_BYTES);
    if (bytes === null) return { kind: 'blocked' };
    const parsed: unknown = JSON.parse(bytes.toString('utf-8'));
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      (parsed as { version?: unknown }).version === 1 &&
      typeof (parsed as { ownerKey?: unknown }).ownerKey === 'string' &&
      typeof (parsed as { complete?: unknown }).complete === 'boolean'
    ) {
      return { kind: 'valid', marker: parsed as LegacyClaimMarker };
    }
    return { kind: 'blocked' };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { kind: 'missing' }
      : { kind: 'blocked' };
  }
}

function readLegacyChoice(): LegacyChoiceRead {
  try {
    const bytes = readBoundedFileNoFollowSync(legacySettingsFilePath(), MAX_SETTINGS_BYTES);
    if (bytes === null) return 'blocked';
    const parsed: unknown = JSON.parse(bytes.toString('utf-8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'blocked';
    return (parsed as { enabled?: unknown }).enabled === false ? 'disabled' : 'not-disabled';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'blocked';
  }
}

function tryCreateLegacyClaim(ownerKey: string): LegacyClaimRead {
  const markerPath = legacyClaimFilePath();
  const temporaryPath = `${markerPath}.init-${process.pid}-${randomUUID()}`;
  try {
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    fs.writeFileSync(
      temporaryPath,
      JSON.stringify({ version: 1, ownerKey, complete: false } satisfies LegacyClaimMarker),
      { encoding: 'utf-8', flag: 'wx', mode: 0o600 },
    );
    fs.linkSync(temporaryPath, markerPath);
    log.info('legacy chat embedding owner claimed', { ownerKey });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      log.warn('failed to claim legacy chat embedding setting', {
        ownerKey,
        errorCode: (error as NodeJS.ErrnoException).code ?? 'UNKNOWN',
      });
    }
  } finally {
    try {
      fs.unlinkSync(temporaryPath);
    } catch {
    }
  }
  return readLegacyClaim();
}

function completeLegacyClaim(ownerKey: string): boolean {
  const markerPath = legacyClaimFilePath();
  const temporaryPath = `${markerPath}.complete-${process.pid}-${randomUUID()}`;
  try {
    fs.writeFileSync(
      temporaryPath,
      JSON.stringify({ version: 1, ownerKey, complete: true } satisfies LegacyClaimMarker),
      { encoding: 'utf-8', flag: 'wx', mode: 0o600 },
    );
    fs.renameSync(temporaryPath, markerPath);
    return true;
  } catch (error) {
    log.warn('failed to complete legacy chat embedding owner claim', {
      ownerKey,
      errorCode: (error as NodeJS.ErrnoException).code ?? 'UNKNOWN',
    });
    return false;
  } finally {
    try {
      fs.unlinkSync(temporaryPath);
    } catch {
    }
  }
}

function migrateLegacyOptOut(context: ChatEmbeddingDefaultContext): 'resolved' | 'pending' | 'unclaimed' {
  const session = getActiveAppSession();
  if (
    context.mode !== 'cloud' ||
    !context.isAuthenticated ||
    !context.membershipKind ||
    session.mode !== 'cloud' ||
    !session.dataOwnerId ||
    context.userId !== session.dataOwnerId ||
    isAppSessionBoundaryPending()
  ) {
    return 'resolved';
  }

  const ownerKey = dataOwnerStorageKey(session.dataOwnerId);
  let claim = readLegacyClaim();
  if (claim.kind === 'valid' && claim.marker.ownerKey !== ownerKey) return 'resolved';
  if (claim.kind === 'valid' && claim.marker.complete) return 'resolved';

  const legacyChoice = readLegacyChoice();
  if (legacyChoice === 'blocked') return 'pending';
  if (legacyChoice !== 'disabled') return 'resolved';

  if (claim.kind === 'missing') {
    if (!hasExclusiveSharedLegacyUserDataAccess()) return 'unclaimed';
    claim = tryCreateLegacyClaim(ownerKey);
  }

  if (claim.kind !== 'valid') return 'pending';
  if (claim.marker.ownerKey !== ownerKey) return 'resolved';
  if (claim.marker.complete) return 'resolved';
  if (!hasExclusiveSharedLegacyUserDataAccess()) return 'pending';

  store.invalidateIfChanged();
  const current = store.readState();
  if (!current.customizedKeys.includes('enabled')) {
    try {
      store.writePatch({ enabled: false }, { preserveDefaults: true });
    } catch (error) {
      log.warn('failed to preserve legacy chat embedding opt-out', {
        ownerKey,
        errorCode: (error as NodeJS.ErrnoException).code ?? 'UNKNOWN',
      });
      return 'pending';
    }
  }

  if (!completeLegacyClaim(ownerKey)) return 'pending';
  try {
    fs.unlinkSync(legacySettingsFilePath());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn('failed to remove migrated legacy chat embedding setting', {
        ownerKey,
        errorCode: (error as NodeJS.ErrnoException).code ?? 'UNKNOWN',
      });
    }
  }
  return 'resolved';
}

function acknowledgePendingLegacyForReset(context: ChatEmbeddingDefaultContext): boolean {
  const session = getActiveAppSession();
  if (
    context.mode !== 'cloud' ||
    !context.isAuthenticated ||
    !session.dataOwnerId ||
    context.userId !== session.dataOwnerId ||
    isAppSessionBoundaryPending() ||
    !hasExclusiveSharedLegacyUserDataAccess()
  ) {
    return false;
  }

  const ownerKey = dataOwnerStorageKey(session.dataOwnerId);
  let claim = readLegacyClaim();
  if (claim.kind === 'missing') claim = tryCreateLegacyClaim(ownerKey);
  if (claim.kind === 'blocked') return completeLegacyClaim(ownerKey);
  if (claim.kind !== 'valid' || claim.marker.ownerKey !== ownerKey) return false;
  return claim.marker.complete || completeLegacyClaim(ownerKey);
}

function assertActiveOwner(context: ChatEmbeddingDefaultContext): void {
  const session = getActiveAppSession();
  if (
    !session.dataOwnerId ||
    isAppSessionBoundaryPending() ||
    (context.mode === 'cloud' && context.userId !== session.dataOwnerId)
  ) {
    throw new Error('chat embedding settings require a stable data owner');
  }
}

function projectState(
  context: ChatEmbeddingDefaultContext,
): OverrideSettingsState<ChatEmbeddingSettings> {
  store.invalidateIfChanged();
  const defaultEnabled = resolveChatEmbeddingDefault(context);
  const pendingLegacyOptOut = migrateLegacyOptOut(context) !== 'resolved';
  const state = store.readState();
  const hasEnabledOverride = state.customizedKeys.includes('enabled');
  const unreadableOrUnknownOwnerOverride = !hasEnabledOverride && fs.existsSync(settingsFilePath());
  const enabled = hasEnabledOverride
    ? state.value.enabled
    : pendingLegacyOptOut || unreadableOrUnknownOwnerOverride
      ? false
      : defaultEnabled;
  const isCustomized =
    hasEnabledOverride || pendingLegacyOptOut || unreadableOrUnknownOwnerOverride;
  return {
    value: { enabled },
    defaults: { enabled: defaultEnabled },
    isCustomized,
    customizedKeys: isCustomized ? ['enabled'] : [],
  };
}

function readChatEmbeddingSettings(
  context: ChatEmbeddingDefaultContext,
): ChatEmbeddingSettings {
  return projectState(context).value;
}

function readChatEmbeddingSettingsState(
  context: ChatEmbeddingDefaultContext,
): OverrideSettingsState<ChatEmbeddingSettings> {
  return projectState(context);
}

async function writeChatEmbeddingEnabled(
  enabled: boolean,
  context: ChatEmbeddingDefaultContext,
  assertWritable?: () => void,
): Promise<OverrideSettingsState<ChatEmbeddingSettings>> {
  assertActiveOwner(context);
  await store.writePatchAtomic({ enabled }, { preserveDefaults: true, assertWritable });
  log.info('chat embedding setting written', { enabled });
  return projectState(context);
}

async function resetChatEmbeddingSettings(
  context: ChatEmbeddingDefaultContext,
  assertWritable?: () => void,
): Promise<OverrideSettingsState<ChatEmbeddingSettings>> {
  assertActiveOwner(context);
  const legacy = migrateLegacyOptOut(context);
  if (legacy !== 'resolved' && !acknowledgePendingLegacyForReset(context)) {
    if (legacy === 'unclaimed') {
      throwIpcError('CHAT_EMBEDDING_LEGACY_OPT_OUT_UNCLAIMED', 'The legacy opt-out requires a desktop with exclusive access to this profile.');
    }
    throw new Error('legacy chat embedding setting migration is still pending');
  }
  await store.resetAtomic({ assertWritable });
  return projectState(context);
}

function projectHostState(state: ReturnType<typeof store.inspect>, context: ChatEmbeddingDefaultContext) {
  if (state.status !== 'ready') return state;
  const defaults = { enabled: resolveChatEmbeddingDefault(context) };
  return { ...state, defaults, value: state.customizedKeys.includes('enabled') ? state.value : defaults };
}
function inspectHostChatEmbeddingSettings(context: ChatEmbeddingDefaultContext) {
  const passive = inspectChatEmbeddingSettings({ ownerRoot: ownerScopedUserDataPath(), userDataPath: ports.userDataDir(), context });
  const current = store.inspect();
  if (passive.status !== 'ready') return { status: 'unavailable' as const, revision: null };
  if (passive.sources.enabled === 'override' && current.status === 'ready' && !current.customizedKeys.includes('enabled')) {
    return { status: 'unavailable' as const, revision: null };
  }
  return projectHostState(current, context);
}
async function commitHostChatEmbeddingSettings(change: OverrideSettingsMutation<ChatEmbeddingSettings>, context: ChatEmbeddingDefaultContext, options: OverrideSettingsCommitOptions) {
  assertActiveOwner(context);
  if (inspectHostChatEmbeddingSettings(context).status !== 'ready') throw new Error('UNREADABLE');
  const result = await store.commitAtomic(change, options);
  return projectHostState(result, context);
}

return {
  readChatEmbeddingSettings,
  readChatEmbeddingSettingsState,
  writeChatEmbeddingEnabled,
  resetChatEmbeddingSettings,
  inspectHostChatEmbeddingSettings,
  commitHostChatEmbeddingSettings,
};
}

export interface ChatEmbeddingWire {
  enabled: boolean;
  isCustomized: boolean;
  defaultEnabled: boolean;
}

export function projectChatEmbeddingWire(
  state: OverrideSettingsState<ChatEmbeddingSettings>,
  available: boolean,
): ChatEmbeddingWire {
  return {
    enabled: available && state.value.enabled,
    isCustomized: state.isCustomized,
    defaultEnabled: available && state.defaults.enabled,
  };
}

export function assertChatEmbeddingMutationOwner(
  raw: unknown,
  current: DataOwnerPushStamp,
  boundaryPending: boolean,
): void {
  const expected = parseChatEmbeddingOwnerStamp(raw);
  if (!expected) throwIpcError('INVALID_PARAMS', 'chat embedding owner stamp required');
  if (!isChatEmbeddingOwnerStampCurrent(expected, current, boundaryPending)) {
    throwIpcError('PRECONDITION_FAILED', 'Chat embedding setting belongs to a stale account session.');
  }
}

export interface ChatEmbeddingControlPorts {
  readonly store: Pick<ChatEmbeddingSettingsStore, 'readChatEmbeddingSettingsState' | 'writeChatEmbeddingEnabled' | 'resetChatEmbeddingSettings'>;
  readonly context: () => ChatEmbeddingDefaultContext;
  readonly available: () => boolean;
  readonly owner: () => DataOwnerPushStamp;
  readonly boundaryPending: () => boolean;
  readonly reconcile: () => Promise<void>;
  readonly logPersistError: (message: string, error: unknown) => void;
}

export function createChatEmbeddingControl(ports: ChatEmbeddingControlPorts, project = projectChatEmbeddingWire) {
  const wire = () => project(ports.store.readChatEmbeddingSettingsState(ports.context()), ports.available());
  async function persist(message: string, write: () => Promise<unknown>): Promise<ChatEmbeddingWire> {
    try {
      await write();
    } catch (error) {
      await ports.reconcile();
      if (!isIpcError(error)) ports.logPersistError(message, error);
      rethrowChatEmbeddingPersistError(error, message);
    }
    await ports.reconcile();
    return wire();
  }
  return {
    get: wire,
    set(enabled: unknown, owner: unknown, assertWritable?: () => void): Promise<ChatEmbeddingWire> {
      if (typeof enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'chat embedding enabled required (boolean)');
      assertChatEmbeddingMutationOwner(owner, ports.owner(), ports.boundaryPending());
      if (enabled && !ports.available()) {
        throwIpcError('UNSUPPORTED_CAPABILITY', 'Chat embedding is not available for this account or region.');
      }
      return persist('Failed to save chat embedding settings',
        () => ports.store.writeChatEmbeddingEnabled(enabled, ports.context(), assertWritable));
    },
    reset(owner: unknown, assertWritable?: () => void): Promise<ChatEmbeddingWire> {
      assertChatEmbeddingMutationOwner(owner, ports.owner(), ports.boundaryPending());
      return persist('Failed to reset chat embedding settings',
        () => ports.store.resetChatEmbeddingSettings(ports.context(), assertWritable));
    },
  };
}
