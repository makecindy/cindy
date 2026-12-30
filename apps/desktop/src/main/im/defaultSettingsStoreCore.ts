import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

import path from 'node:path';

import {
  IM_DEFAULT_SETTINGS,
  IM_DEFAULT_SETTINGS_CHANNELS,
  type ImDefaultBuiltinAgentKind,
  type ImDefaultAgentKind,
  type ImDefaultAgentSettings,
  type ImDefaultPermissionMode,
  type ImDefaultPluginEngineSettings,
  type ImDefaultSettingsChannel,
  type ImDefaultSettingsPatch,
  type ImDefaultSettings,
  isImDefaultAgentKind,
  isImDefaultEffort,
  isImDefaultPermissionMode,
  isImDefaultPluginEngineEffort,
} from '../../shared/imDefaultSettings.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import { dataOwnerStorageKey } from '../dataOwnerPath.js';
import { OWNER_NAMESPACE_CLAIM_MARKER, parseOwnerNamespaceClaim, readLegacyImOwnerKey } from '../legacyOwnerMarkersCore.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../profile/profileRegistryModel.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import {
  createOverrideSettingsFile,
  type OverrideSettingsState,
} from '../maker-host/override-settings-file.js';

import { inspectSettingsJson } from '../maker-host/inspect-settings-json.js';
import { validateOptionalSettingsFields } from '../maker-host/settings-inspection.js';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import { renameSyncWithRetry } from '../utils/atomicWriteFile.js';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';

function validateInspectionSettings(raw: Record<string, unknown>): void {
  const nullableText = (value: unknown) => value === null || typeof value === 'string';
  validateOptionalSettingsFields(raw, { agentKind: isImDefaultAgentKind, permissionMode: isImDefaultPermissionMode,
    groupPermissionMode: isImDefaultPermissionMode, groupCtrPermissionMode: isImDefaultPermissionMode,
    modelGroup: nullableText,
    providerId: nullableText, model: value => typeof value === 'string', effort: isImDefaultEffort, agents: isRecord });
  if (isRecord(raw.agents)) {
    for (const agent of ['claude-code', 'codex', 'pi']) {
      const route = raw.agents[agent];
      if (route === undefined) continue;
      if (!isRecord(route)) throw new Error('invalid IM route');
      validateOptionalSettingsFields(route, { providerId: nullableText, model: value => typeof value === 'string', effort: isImDefaultEffort });
    }
    if (raw.agents.acp !== undefined) {
      if (!isRecord(raw.agents.acp)) throw new Error('invalid IM route');
      validateOptionalSettingsFields(raw.agents.acp, {
        agentDeviceId: nullableText,
        providerId: nullableText,
        model: value => typeof value === 'string',
        effort: isImDefaultPluginEngineEffort,
      });
    }
  }
}
function inspectNormalizeDocument(raw: Record<string, unknown>): ImDefaultSettingsDocument {
  validateOptionalSettingsFields(raw, { schemaVersion: value => value === 1 || value === 2 || value === 3, global: isRecord, channels: isRecord });
  validateInspectionSettings(raw);
  if (isRecord(raw.global)) validateInspectionSettings(raw.global);
  if (isRecord(raw.channels)) for (const channel of IM_DEFAULT_SETTINGS_CHANNELS) {
    const value = raw.channels[channel];
    if (value === undefined) continue;
    if (!isRecord(value)) throw new Error('invalid IM channel');
    validateInspectionSettings(value);
  }
  return normalizeDocument(raw);
}

export function inspectImDefaultSettings(ownerRoot: string, userDataPath: string) {
  const result = inspectSettingsJson(path.join(ownerRoot, 'im-default-settings.json'), inspectNormalizeDocument);
  if (result.status === 'ready' && result.missing && path.resolve(ownerRoot) !== path.resolve(userDataPath)) {
    try { fs.lstatSync(path.join(userDataPath, 'im-default-settings.json'), { bigint: true }); return { status: 'migrationPending' as const }; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { status: 'unreadable' as const }; }
  }
  return result.status === 'ready' ? { ...result, legacy: usesLegacyRootSettings(result.raw) } : result;
}

const log = desktopMakerLogger.child('im-default-settings-store');
const SETTINGS_SCHEMA_VERSION = 3;
const MAX_IM_DEFAULT_SETTINGS_BYTES = 64 * 1024;
const CONTROLLED_ERRNO_RE = /^[A-Z][A-Z0-9_]{1,31}$/;

interface ImDefaultSettingsDocument {
  schemaVersion: typeof SETTINGS_SCHEMA_VERSION;
  global: ImDefaultSettings;
  channels: Record<ImDefaultSettingsChannel, ImDefaultSettings>;
}

const IM_DEFAULT_SETTINGS_DOCUMENT: ImDefaultSettingsDocument = {
  schemaVersion: SETTINGS_SCHEMA_VERSION,
  global: cloneSettings(IM_DEFAULT_SETTINGS),
  channels: Object.fromEntries(
    IM_DEFAULT_SETTINGS_CHANNELS.map((channel) => [channel, cloneSettings(IM_DEFAULT_SETTINGS)]),
  ) as Record<ImDefaultSettingsChannel, ImDefaultSettings>,
};

function failClosedImDefaultSettings(): ImDefaultSettings {
  return {
    ...cloneSettings(IM_DEFAULT_SETTINGS),
    permissionMode: 'ask',
    groupPermissionMode: 'ask',
  };
}

function cloneDocument(doc: ImDefaultSettingsDocument): ImDefaultSettingsDocument {
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    global: cloneSettings(doc.global),
    channels: Object.fromEntries(
      IM_DEFAULT_SETTINGS_CHANNELS.map((channel) => [channel, cloneSettings(doc.channels[channel])]),
    ) as Record<ImDefaultSettingsChannel, ImDefaultSettings>,
  };
}

function normalizeSettings(raw: unknown): ImDefaultSettings {
  if (!raw || typeof raw !== 'object') return { ...IM_DEFAULT_SETTINGS };
  const r = raw as Record<string, unknown>;
  const rawAgentKind = isImDefaultAgentKind(r.agentKind) ? r.agentKind : IM_DEFAULT_SETTINGS.agentKind;
  const rawAgents = isRecord(r.agents) ? r.agents : {};
  const legacySettings = legacyAgentSettings(r);
  const acp = normalizePluginEngineSettings(rawAgents.acp);
  const agentKind = rawAgentKind === 'acp' && !acp ? IM_DEFAULT_SETTINGS.agentKind : rawAgentKind;
  const modelGroup =
    typeof r.modelGroup === 'string' && r.modelGroup.trim()
      ? r.modelGroup.trim().slice(0, 128)
      : undefined;
  return {
    agentKind,
    permissionMode: isImDefaultPermissionMode(r.permissionMode)
      ? r.permissionMode
      : IM_DEFAULT_SETTINGS.permissionMode,
    groupPermissionMode: readGroupPermissionMode(r),
    ...(modelGroup ? { modelGroup } : {}),
    agents: {
      'claude-code': normalizeAgentSettings(
        'claude-code',
        rawAgentOrLegacy(rawAgents, 'claude-code', agentKind, legacySettings),
      ),
      codex: normalizeAgentSettings(
        'codex',
        rawAgentOrLegacy(rawAgents, 'codex', agentKind, legacySettings),
      ),
      pi: normalizeAgentSettings(
        'pi',
        rawAgentOrLegacy(rawAgents, 'pi', agentKind, legacySettings),
      ),
      ...(acp ? { acp } : {}),
    },
  };
}

function readGroupPermissionMode(r: Record<string, unknown>): ImDefaultPermissionMode {
  if (isImDefaultPermissionMode(r.groupPermissionMode)) return r.groupPermissionMode;
  if (isImDefaultPermissionMode(r.groupCtrPermissionMode)) return r.groupCtrPermissionMode;
  return IM_DEFAULT_SETTINGS.groupPermissionMode;
}

function normalizeChannelSettings(raw: unknown): ImDefaultSettings {
  return normalizeSettings(raw);
}

function usesLegacyRootSettings(record: Record<string, unknown>): boolean {
  if ((record.schemaVersion === 2 || record.schemaVersion === 3) && isRecord(record.channels)
    && !('providerId' in record || 'model' in record || 'effort' in record)
    && record.global === undefined && record.agentKind === IM_DEFAULT_SETTINGS.agentKind
    && JSON.stringify(record.agents) === JSON.stringify(IM_DEFAULT_SETTINGS.agents)) return false;
  const hasLegacyScalarOverrides =
    'providerId' in record || 'model' in record || 'effort' in record;
  const globalRecord = isRecord(record.global) ? record.global : null;
  const normalizedGlobal = globalRecord ? normalizeSettings(globalRecord) : null;
  const rootAgentKindDiverges =
    'agentKind' in record && normalizedGlobal !== null &&
    record.agentKind !== normalizedGlobal.agentKind;
  const rootAgentsOnlyWithDefaultGlobal =
    'agents' in record && isRecord(record.agents) &&
    !('agentKind' in record) && normalizedGlobal !== null &&
    JSON.stringify(normalizedGlobal.agents) ===
      JSON.stringify(IM_DEFAULT_SETTINGS.agents);
  const hasLegacyAgentFields =
    ('agentKind' in record || 'agents' in record) &&
    (globalRecord === null || rootAgentKindDiverges || rootAgentsOnlyWithDefaultGlobal);
  return hasLegacyScalarOverrides || hasLegacyAgentFields;
}

function normalizeDocument(raw: unknown): ImDefaultSettingsDocument {
  const record = isRecord(raw) ? raw : {};

  const hasLegacyRootSettings = usesLegacyRootSettings(record);

  if (hasLegacyRootSettings) {
    const legacy = normalizeSettings(record);
    return {
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      global: cloneSettings(legacy),
      channels: Object.fromEntries(
        IM_DEFAULT_SETTINGS_CHANNELS.map((channel) => [
          channel,
          normalizeChannelSettings(legacy),
        ]),
      ) as Record<ImDefaultSettingsChannel, ImDefaultSettings>,
    };
  }

  const rawChannels = isRecord(record.channels) ? record.channels : {};
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    global: normalizeSettings(record.global),
    channels: Object.fromEntries(
      IM_DEFAULT_SETTINGS_CHANNELS.map((channel) => [
        channel,
        normalizeChannelSettings(rawChannels[channel]),
      ]),
    ) as Record<ImDefaultSettingsChannel, ImDefaultSettings>,
  };
}

function rawAgentOrLegacy(
  rawAgents: Record<string, unknown>,
  target: ImDefaultBuiltinAgentKind,
  selected: ImDefaultAgentKind,
  legacySettings: Partial<ImDefaultAgentSettings> | null,
): unknown {
  const raw = rawAgents[target];
  if (target !== selected || !legacySettings) return raw ?? null;
  if (!isRecord(raw)) return legacySettings;
  return agentSettingsMatchesDefaults(target, raw) ? legacySettings : raw;
}

function agentSettingsMatchesDefaults(
  agentKind: ImDefaultBuiltinAgentKind,
  raw: Record<string, unknown>,
): boolean {
  const normalized = normalizeAgentSettings(agentKind, raw);
  return JSON.stringify(normalized) === JSON.stringify(IM_DEFAULT_SETTINGS.agents[agentKind]);
}

function normalizeAgentSettings(
  agentKind: ImDefaultBuiltinAgentKind,
  raw: unknown,
): ImDefaultAgentSettings {
  const defaults = IM_DEFAULT_SETTINGS.agents[agentKind];
  if (!isRecord(raw)) return { ...defaults };
  return {
    ...(typeof raw.agentDeviceId === 'string' && raw.agentDeviceId.trim()
      ? { agentDeviceId: raw.agentDeviceId.trim() } : {}),
    providerId:
      typeof raw.providerId === 'string' && raw.providerId.trim() ? raw.providerId.trim() : null,
    model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : defaults.model,
    effort: isImDefaultEffort(raw.effort) ? raw.effort : defaults.effort,
  };
}

function normalizePluginEngineSettings(raw: unknown): ImDefaultPluginEngineSettings | undefined {
  if (!isRecord(raw)) return undefined;
  const providerId =
    typeof raw.providerId === 'string' && raw.providerId.trim() ? raw.providerId.trim() : null;
  const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : '';
  if (!pluginEngineKeyFromProviderId(providerId) || !model) return undefined;
  return {
    ...(typeof raw.agentDeviceId === 'string' && raw.agentDeviceId.trim()
      ? { agentDeviceId: raw.agentDeviceId.trim() } : {}),
    providerId,
    model,
    effort: isImDefaultPluginEngineEffort(raw.effort) ? raw.effort : '',
  };
}

function legacyAgentSettings(raw: Record<string, unknown>): Partial<ImDefaultAgentSettings> | null {
  if (!('providerId' in raw) && !('model' in raw) && !('effort' in raw)) return null;
  return {
    providerId:
      typeof raw.providerId === 'string' && raw.providerId.trim() ? raw.providerId.trim() : null,
    model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : undefined,
    effort: isImDefaultEffort(raw.effort) ? raw.effort : undefined,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

type StrictScopedDocumentInspection =
  | { status: 'missing'; file: string; doc: ImDefaultSettingsDocument }
  | { status: 'ready'; file: string; stat: fs.BigIntStats; bytes: Buffer; doc: ImDefaultSettingsDocument }
  | { status: 'unreadable'; file: string; stage: string; code: string };

type StrictScopedBaseline = Exclude<StrictScopedDocumentInspection, { status: 'unreadable' }>;

function sanitizedErrorCode(fallback: string, error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && CONTROLLED_ERRNO_RE.test(code)) return code;
  return fallback;
}

function lstatSafe(target: string): { ok: true; stat: fs.BigIntStats | undefined } | { ok: false; code: string } {
  try {
    return { ok: true, stat: fs.lstatSync(target, { bigint: true, throwIfNoEntry: false }) };
  } catch (error) {
    return { ok: false, code: sanitizedErrorCode('LSTAT_FAILED', error) };
  }
}

function sameFileIdentity(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  if (left.dev !== 0n && left.ino !== 0n && right.dev !== 0n && right.ino !== 0n) {
    return (
      left.dev === right.dev
      && left.ino === right.ino
      && left.mode === right.mode
      && left.size === right.size
      && left.mtimeNs === right.mtimeNs
      && left.ctimeNs === right.ctimeNs
    );
  }
  return (
    left.mode === right.mode
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs
  );
}

function isSupportedSchemaVersion(raw: Record<string, unknown>): boolean {
  if (!Object.hasOwn(raw, 'schemaVersion') || raw.schemaVersion === undefined) return true;
  return raw.schemaVersion === 1 || raw.schemaVersion === 2 || raw.schemaVersion === 3;
}

type ExplicitPermissionRead =
  | { kind: 'absent' }
  | { kind: 'invalid' }
  | { kind: 'valid'; value: ImDefaultPermissionMode };

function readExplicitPermissionMode(r: Record<string, unknown>): ExplicitPermissionRead {
  if (!Object.hasOwn(r, 'permissionMode') || r.permissionMode === undefined) {
    return { kind: 'absent' };
  }
  return isImDefaultPermissionMode(r.permissionMode)
    ? { kind: 'valid', value: r.permissionMode }
    : { kind: 'invalid' };
}

function readExplicitGroupPermissionMode(r: Record<string, unknown>): ExplicitPermissionRead {
  if (Object.hasOwn(r, 'groupPermissionMode') && r.groupPermissionMode !== undefined) {
    return isImDefaultPermissionMode(r.groupPermissionMode)
      ? { kind: 'valid', value: r.groupPermissionMode }
      : { kind: 'invalid' };
  }
  if (Object.hasOwn(r, 'groupCtrPermissionMode') && r.groupCtrPermissionMode !== undefined) {
    return isImDefaultPermissionMode(r.groupCtrPermissionMode)
      ? { kind: 'valid', value: r.groupCtrPermissionMode }
      : { kind: 'invalid' };
  }
  return { kind: 'absent' };
}

function resolveScopedPermission(
  read: ExplicitPermissionRead,
  fallback: ImDefaultPermissionMode,
): ImDefaultPermissionMode {
  if (read.kind === 'invalid') return 'ask';
  if (read.kind === 'valid') return read.value;
  return fallback;
}

function mergeMixedPermission(
  rootRead: ExplicitPermissionRead,
  channelRead: ExplicitPermissionRead,
  fallback: ImDefaultPermissionMode,
): ImDefaultPermissionMode {
  if (rootRead.kind === 'invalid' || channelRead.kind === 'invalid') return 'ask';
  if (rootRead.kind === 'valid' && rootRead.value === 'ask') return 'ask';
  if (channelRead.kind === 'valid' && channelRead.value === 'ask') return 'ask';
  if (rootRead.kind === 'absent') {
    if (channelRead.kind === 'valid' && channelRead.value !== 'bypassPermissions') {
      return channelRead.value;
    }
    return fallback;
  }
  return rootRead.value;
}

function normalizeScopedSettings(raw: unknown): ImDefaultSettings {
  const base = normalizeSettings(raw);
  if (!isRecord(raw)) return base;
  return {
    ...base,
    permissionMode: resolveScopedPermission(
      readExplicitPermissionMode(raw),
      IM_DEFAULT_SETTINGS.permissionMode,
    ),
    groupPermissionMode: resolveScopedPermission(
      readExplicitGroupPermissionMode(raw),
      IM_DEFAULT_SETTINGS.groupPermissionMode,
    ),
  };
}

function tightenSlotPermissions(base: ImDefaultSettings): ImDefaultSettings {
  return {
    ...cloneSettings(base),
    permissionMode: 'ask',
    groupPermissionMode: 'ask',
  };
}

function normalizeParsedScopedDocument(parsed: Record<string, unknown>): ImDefaultSettingsDocument {
  const badGlobal = Object.hasOwn(parsed, 'global') && parsed.global !== undefined && !isRecord(parsed.global);
  const badChannels = Object.hasOwn(parsed, 'channels') && parsed.channels !== undefined && !isRecord(parsed.channels);
  const rawMerged: Record<string, unknown> = { ...IM_DEFAULT_SETTINGS_DOCUMENT, ...parsed };
  const legacyBranch = usesLegacyRootSettings(rawMerged);
  const rawChannels = isRecord(parsed.channels) ? parsed.channels : null;

  if (legacyBranch) {
    const legacyBase = normalizeScopedSettings(rawMerged);
    const rootPerm = readExplicitPermissionMode(parsed);
    const rootGroupPerm = readExplicitGroupPermissionMode(parsed);
    return {
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      global: badGlobal ? tightenSlotPermissions(legacyBase) : cloneSettings(legacyBase),
      channels: Object.fromEntries(
        IM_DEFAULT_SETTINGS_CHANNELS.map((channel) => {
          if (badChannels) return [channel, tightenSlotPermissions(legacyBase)];
          if (rawChannels && Object.hasOwn(rawChannels, channel) && rawChannels[channel] !== undefined) {
            const rawChannel = rawChannels[channel];
            if (!isRecord(rawChannel)) return [channel, tightenSlotPermissions(legacyBase)];
            if (badGlobal) {
              const next = cloneSettings(legacyBase);
              next.permissionMode = mergeMixedPermission(
                rootPerm,
                readExplicitPermissionMode(rawChannel),
                IM_DEFAULT_SETTINGS.permissionMode,
              );
              next.groupPermissionMode = mergeMixedPermission(
                rootGroupPerm,
                readExplicitGroupPermissionMode(rawChannel),
                IM_DEFAULT_SETTINGS.groupPermissionMode,
              );
              return [channel, next];
            }
          }
          return [channel, cloneSettings(legacyBase)];
        }),
      ) as Record<ImDefaultSettingsChannel, ImDefaultSettings>,
    };
  }

  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    global: badGlobal ? failClosedImDefaultSettings() : normalizeScopedSettings(rawMerged.global),
    channels: Object.fromEntries(
      IM_DEFAULT_SETTINGS_CHANNELS.map((channel) => {
        if (badChannels) return [channel, failClosedImDefaultSettings()];
        if (rawChannels && Object.hasOwn(rawChannels, channel) && rawChannels[channel] !== undefined) {
          const rawChannel = rawChannels[channel];
          if (!isRecord(rawChannel)) return [channel, failClosedImDefaultSettings()];
          return [channel, normalizeScopedSettings(rawChannel)];
        }
        return [channel, cloneSettings(IM_DEFAULT_SETTINGS)];
      }),
    ) as Record<ImDefaultSettingsChannel, ImDefaultSettings>,
  };
}

function inspectStrictScopedDocument(file: string): StrictScopedDocumentInspection {
  const before = lstatSafe(file);
  if (!before.ok) return { status: 'unreadable', file, stage: 'lstat', code: before.code };
  if (!before.stat) return { status: 'missing', file, doc: cloneDocument(IM_DEFAULT_SETTINGS_DOCUMENT) };
  if (before.stat.isSymbolicLink()) return { status: 'unreadable', file, stage: 'lstat', code: 'ELOOP' };
  if (!before.stat.isFile()) return { status: 'unreadable', file, stage: 'lstat', code: 'NOT_REGULAR_FILE' };
  if (before.stat.size > BigInt(MAX_IM_DEFAULT_SETTINGS_BYTES)) {
    return { status: 'unreadable', file, stage: 'size', code: 'FILE_TOO_LARGE' };
  }

  let bytes: Buffer | null;
  try {
    bytes = readBoundedFileNoFollowSync(file, MAX_IM_DEFAULT_SETTINGS_BYTES);
  } catch (error) {
    const code = sanitizedErrorCode('READ_FAILED', error);
    if (code === 'ENOENT') {
      const recheck = lstatSafe(file);
      if (recheck.ok && !recheck.stat) {
        return { status: 'missing', file, doc: cloneDocument(IM_DEFAULT_SETTINGS_DOCUMENT) };
      }
      return {
        status: 'unreadable',
        file,
        stage: 'lstat',
        code: recheck.ok && recheck.stat?.isSymbolicLink() ? 'ELOOP' : 'ENOENT_RACE',
      };
    }
    return { status: 'unreadable', file, stage: 'read', code };
  }
  if (bytes === null) return { status: 'unreadable', file, stage: 'read', code: 'READ_REJECTED' };

  const after = lstatSafe(file);
  if (
    !after.ok
    || !after.stat
    || after.stat.isSymbolicLink()
    || !after.stat.isFile()
    || !sameFileIdentity(before.stat, after.stat)
  ) {
    return { status: 'unreadable', file, stage: 'lstat', code: 'FILE_CHANGED' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { status: 'unreadable', file, stage: 'parse', code: 'INVALID_JSON' };
  }
  if (!isRecord(parsed)) {
    return { status: 'unreadable', file, stage: 'root', code: 'INVALID_ROOT' };
  }
  if (!isSupportedSchemaVersion(parsed)) {
    return { status: 'unreadable', file, stage: 'version', code: 'UNSUPPORTED_SCHEMA_VERSION' };
  }

  return {
    status: 'ready',
    file,
    stat: after.stat,
    bytes,
    doc: normalizeParsedScopedDocument(parsed),
  };
}

function unreadableScopedError(stage: string, code: string) {
  return createIpcError(
    'PRECONDITION_FAILED',
    `IM default settings file is unreadable (${stage}:${code}); refusing to overwrite it`,
  );
}

function assertStrictBaselineUnchanged(baseline: StrictScopedBaseline): void {
  const current = inspectStrictScopedDocument(baseline.file);
  if (current.status === 'unreadable') {
    throw unreadableScopedError(current.stage, current.code);
  }
  if (baseline.status === 'missing') {
    if (current.status !== 'missing') {
      throw createIpcError('PRECONDITION_FAILED', 'IM default settings file changed before save');
    }
    return;
  }
  if (
    current.status !== 'ready'
    || !sameFileIdentity(current.stat, baseline.stat)
    || !current.bytes.equals(baseline.bytes)
  ) {
    throw createIpcError('PRECONDITION_FAILED', 'IM default settings file changed before save');
  }
}

function commitStrictScopedDocument(
  file: string,
  baseline: StrictScopedBaseline,
  nextDoc: ImDefaultSettingsDocument,
  assertPublish?: () => void,
): void {
  const overrides = documentOverrides(nextDoc, IM_DEFAULT_SETTINGS_DOCUMENT);
  const checkPublish = () => {
    assertPublish?.();
    assertStrictBaselineUnchanged(baseline);
  };

  if (Object.keys(overrides).length === 0) {
    checkPublish();
    if (baseline.status === 'missing') return;
    try {
      fs.unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    }
    return;
  }

  const serialized = JSON.stringify(overrides, null, 2);
  if (Buffer.byteLength(serialized, 'utf-8') > MAX_IM_DEFAULT_SETTINGS_BYTES) {
    throw createIpcError(
      'PRECONDITION_FAILED',
      `IM default settings exceed ${MAX_IM_DEFAULT_SETTINGS_BYTES} byte limit`,
    );
  }

  fs.mkdirSync(path.dirname(file), { recursive: true });
  checkPublish();
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const openFlags = fs.constants.O_WRONLY
    | fs.constants.O_CREAT
    | fs.constants.O_EXCL
    | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(tmp, openFlags, 0o600);
  let replaced = false;
  let identity: fs.BigIntStats | undefined;
  try {
    try {
      identity = fs.fstatSync(fd, { bigint: true });
      checkPublish();
      fs.writeFileSync(fd, serialized, 'utf-8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    renameSyncWithRetry(tmp, file, true, checkPublish);
    replaced = true;
  } finally {
    if (!replaced && identity) {
      try {
        const entry = fs.lstatSync(tmp, { bigint: true, throwIfNoEntry: false });
        if (entry && entry.dev === identity.dev && entry.ino === identity.ino && entry.ino !== 0n) {
          fs.rmSync(tmp, { force: true });
        }
      } catch {
      }
    }
  }
}

export function createImDefaultSettingsStore(settingsFilePath: () => string, prepareLockedWrite?: () => void) {
  const warnDedupe = new Map<string, string>();

  function warnUnreadableOnce(file: string, stage: string, code: string): void {
    const sig = `${stage}\0${code}`;
    if (warnDedupe.get(file) === sig) return;
    warnDedupe.set(file, sig);
    log.warn('im-default settings unreadable; using restricted defaults', { stage, code });
  }

  function inspectForRead(): StrictScopedDocumentInspection {
    let file: string;
    try {
      file = settingsFilePath();
    } catch (error) {
      const code = sanitizedErrorCode('PATH_FAILED', error);
      warnUnreadableOnce('<path>', 'path', code);
      return { status: 'unreadable', file: '<path>', stage: 'path', code };
    }
    const inspected = inspectStrictScopedDocument(file);
    if (inspected.status === 'unreadable') {
      warnUnreadableOnce(file, inspected.stage, inspected.code);
    } else {
      warnDedupe.delete(file);
    }
    return inspected;
  }

  function readImDefaultSettings(channel?: ImDefaultSettingsChannel): ImDefaultSettings {
    const inspected = inspectForRead();
    if (inspected.status === 'unreadable') return failClosedImDefaultSettings();
    return cloneSettings(channel ? inspected.doc.channels[channel] : inspected.doc.global);
  }

  function readImDefaultSettingsState(
    channel?: ImDefaultSettingsChannel,
  ): OverrideSettingsState<ImDefaultSettings> {
    return imDefaultSettingsState(readImDefaultSettings(channel));
  }

  function readBaselineForWrite(file: string): StrictScopedBaseline {
    const inspected = inspectStrictScopedDocument(file);
    if (inspected.status === 'unreadable') {
      warnUnreadableOnce(file, inspected.stage, inspected.code);
      throw unreadableScopedError(inspected.stage, inspected.code);
    }
    warnDedupe.delete(file);
    return inspected;
  }

  function applyPatchToDocument(
    document: ImDefaultSettingsDocument,
    patch: ImDefaultSettingsPatch,
    channel?: ImDefaultSettingsChannel,
  ): ImDefaultSettingsDocument {
    const current = channel ? document.channels[channel] : document.global;
    const next = mergeSettingsPatch(current, patch);
    return channel
      ? { ...document, channels: { ...document.channels, [channel]: next } }
      : { ...document, global: next };
  }

  function applyResetToDocument(
    document: ImDefaultSettingsDocument,
    channel?: ImDefaultSettingsChannel,
  ): ImDefaultSettingsDocument {
    return channel
      ? { ...document, channels: { ...document.channels, [channel]: cloneSettings(IM_DEFAULT_SETTINGS) } }
      : { ...document, global: cloneSettings(IM_DEFAULT_SETTINGS) };
  }

  function writeImDefaultSettingsPatch(
    patch: ImDefaultSettingsPatch,
    channel?: ImDefaultSettingsChannel,
  ): OverrideSettingsState<ImDefaultSettings> {
    const file = settingsFilePath();
    const baseline = readBaselineForWrite(file);
    const nextDoc = applyPatchToDocument(baseline.doc, patch, channel);
    commitStrictScopedDocument(file, baseline, nextDoc);
    log.info('im default settings written', { channel: channel ?? 'global', patch });
    return imDefaultSettingsState(cloneSettings(channel ? nextDoc.channels[channel] : nextDoc.global));
  }

  async function writeImDefaultSettingsPatchAtomic(
    patch: ImDefaultSettingsPatch,
    channel?: ImDefaultSettingsChannel,
    options?: { assertWritable?: () => void },
  ): Promise<OverrideSettingsState<ImDefaultSettings>> {
    const checkWritable = () => {
      options?.assertWritable?.();
    };
    const file = settingsFilePath();
    checkWritable();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let committed: ImDefaultSettingsDocument | undefined;
    await withCrossProcessLock(
      `${file}.lock`,
      { label: 'im-default-settings', waitMs: 12_000, beforeAttempt: checkWritable },
      async (status) => {
        if (!status.held) {
          throw new Error('im-default settings are busy in another process');
        }
        const assertScopeAndWritable = () => {
          checkWritable();
          if (settingsFilePath() !== file) {
            throw new Error('im-default settings scope changed while waiting for the write lock');
          }
        };
        assertScopeAndWritable();
        prepareLockedWrite?.();
        const baseline = readBaselineForWrite(file);
        const nextDoc = applyPatchToDocument(baseline.doc, patch, channel);
        commitStrictScopedDocument(file, baseline, nextDoc, assertScopeAndWritable);
        committed = nextDoc;
      },
    );
    log.info('im default settings written', { channel: channel ?? 'global', patch });
    const value = committed
      ? cloneSettings(channel ? committed.channels[channel] : committed.global)
      : readImDefaultSettings(channel);
    return imDefaultSettingsState(value);
  }

  async function resetImDefaultSettingsAtomic(
    channel?: ImDefaultSettingsChannel,
    options?: { assertWritable?: () => void },
  ): Promise<OverrideSettingsState<ImDefaultSettings>> {
    const checkWritable = () => {
      options?.assertWritable?.();
    };
    const file = settingsFilePath();
    checkWritable();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let committed: ImDefaultSettingsDocument | undefined;
    await withCrossProcessLock(
      `${file}.lock`,
      { label: 'im-default-settings', waitMs: 12_000, beforeAttempt: checkWritable },
      async (status) => {
        if (!status.held) {
          throw new Error('im-default settings are busy in another process');
        }
        const assertScopeAndWritable = () => {
          checkWritable();
          if (settingsFilePath() !== file) {
            throw new Error('im-default settings scope changed while waiting for the write lock');
          }
        };
        assertScopeAndWritable();
        prepareLockedWrite?.();
        const baseline = readBaselineForWrite(file);
        const nextDoc = applyResetToDocument(baseline.doc, channel);
        commitStrictScopedDocument(file, baseline, nextDoc, assertScopeAndWritable);
        committed = nextDoc;
      },
    );
    log.info('im default settings reset', { channel: channel ?? 'global' });
    const value = committed
      ? cloneSettings(channel ? committed.channels[channel] : committed.global)
      : readImDefaultSettings(channel);
    return imDefaultSettingsState(value);
  }

  function previewImDefaultSettingsChange(
    patch: ImDefaultSettingsPatch,
    channel?: ImDefaultSettingsChannel,
  ): { current: ImDefaultSettings; next: ImDefaultSettings } {
    const inspected = inspectForRead();
    if (inspected.status === 'unreadable') {
      const restricted = failClosedImDefaultSettings();
      return { current: restricted, next: cloneSettings(restricted) };
    }
    const current = cloneSettings(channel ? inspected.doc.channels[channel] : inspected.doc.global);
    return { current, next: mergeSettingsPatch(current, patch) };
  }

  function previewImDefaultSettingsReset(
    channel?: ImDefaultSettingsChannel,
  ): { current: ImDefaultSettings; next: ImDefaultSettings } {
    const inspected = inspectForRead();
    if (inspected.status === 'unreadable') {
      const restricted = failClosedImDefaultSettings();
      return { current: restricted, next: cloneSettings(restricted) };
    }
    const current = cloneSettings(channel ? inspected.doc.channels[channel] : inspected.doc.global);
    return {
      current,
      next: cloneSettings(IM_DEFAULT_SETTINGS),
    };
  }

  function previewImDefaultSettingsPatch(
    patch: ImDefaultSettingsPatch,
    channel?: ImDefaultSettingsChannel,
  ): ImDefaultSettings {
    const inspected = inspectForRead();
    if (inspected.status === 'unreadable') return failClosedImDefaultSettings();
    const current = cloneSettings(channel ? inspected.doc.channels[channel] : inspected.doc.global);
    return mergeSettingsPatch(current, patch);
  }

  function resetImDefaultSettings(): ImDefaultSettings {
    const file = settingsFilePath();
    const baseline = readBaselineForWrite(file);
    commitStrictScopedDocument(file, baseline, cloneDocument(IM_DEFAULT_SETTINGS_DOCUMENT));
    log.info('im default settings reset to defaults', { channel: 'all' });
    return cloneSettings(IM_DEFAULT_SETTINGS);
  }

  function resetImDefaultSettingsGlobal(): OverrideSettingsState<ImDefaultSettings> {
    const file = settingsFilePath();
    const baseline = readBaselineForWrite(file);
    const nextDoc = applyResetToDocument(baseline.doc);
    commitStrictScopedDocument(file, baseline, nextDoc);
    log.info('im default settings reset', { channel: 'global' });
    return imDefaultSettingsState(cloneSettings(nextDoc.global));
  }

  function resetImDefaultSettingsChannel(
    channel: ImDefaultSettingsChannel,
  ): OverrideSettingsState<ImDefaultSettings> {
    const file = settingsFilePath();
    const baseline = readBaselineForWrite(file);
    const nextDoc = applyResetToDocument(baseline.doc, channel);
    commitStrictScopedDocument(file, baseline, nextDoc);
    log.info('im default settings reset', { channel });
    return imDefaultSettingsState(cloneSettings(nextDoc.channels[channel]));
  }
  return {
    readImDefaultSettings,
    readImDefaultSettingsState,
    writeImDefaultSettingsPatch,
    writeImDefaultSettingsPatchAtomic,
    previewImDefaultSettingsPatch,
    previewImDefaultSettingsChange,
    previewImDefaultSettingsReset,
    resetImDefaultSettings,
    resetImDefaultSettingsGlobal,
    resetImDefaultSettingsChannel,
    resetImDefaultSettingsAtomic,
  };
}

function imDefaultSettingsState(value: ImDefaultSettings): OverrideSettingsState<ImDefaultSettings> {
  const customizedKeys = settingsCustomizedKeys(value, IM_DEFAULT_SETTINGS);
  return { value, isCustomized: customizedKeys.length > 0, defaults: cloneSettings(IM_DEFAULT_SETTINGS), customizedKeys };
}

const migrationPending = () => createIpcError('PRECONDITION_FAILED', '旧版 IM 默认设置尚未完成归属迁移，请在普通桌面模式完成迁移后重试');

function imSettingsPathExists(file: string): boolean {
  try { fs.lstatSync(file, { bigint: true }); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw migrationPending();
  }
}

function claimedLegacyImSettingsPath(root: string, ownerId: string | null): string | null {
  if (!ownerId || ownerId === LOCAL_PROFILE_DATA_OWNER_ID) return null;
  const legacy = path.join(root, 'im-default-settings.json');
  if (!imSettingsPathExists(legacy)) return null;
  const ownerKey = dataOwnerStorageKey(ownerId);
  const claim = inspectSettingsJson(path.join(root, OWNER_NAMESPACE_CLAIM_MARKER), parseOwnerNamespaceClaim, 4096);
  if (claim.status !== 'ready' || !claim.value) throw migrationPending();
  if (claim.value.ownerKey !== ownerKey) return null;
  const imOwnerKey = readLegacyImOwnerKey(root);
  if (imOwnerKey && imOwnerKey !== ownerKey) return null;
  if (!claim.value.complete || imOwnerKey === null) throw migrationPending();
  return legacy;
}

function readImSettingsDocument(file: string) {
  const settings = inspectSettingsJson(file, normalizeDocument);
  if (settings.status !== 'ready') throw migrationPending();
  return settings.missing ? null : settings;
}

function retireLegacyImSettings(legacy: string, scoped: string): void {
  if (!readImSettingsDocument(scoped)) throw migrationPending();
  fs.rmSync(legacy, { force: true });
}

export function retireLegacyImSettingsBeforeScopedReset(
  root: string,
  ownerId: string | null,
  scoped: string,
  canRetire: () => boolean,
): void {
  const legacy = claimedLegacyImSettingsPath(root, ownerId);
  if (!legacy) return;
  if (!canRetire()) throw migrationPending();
  retireLegacyImSettings(legacy, scoped);
}

export function createHostOwnerImDefaultSettingsStore(paths: {
  userDataDir: () => string;
  scopedFile: () => string;
  ownerId: () => string | null;
}) {
  const scopedStore = createImDefaultSettingsStore(paths.scopedFile, prepareWrite);
  const claimedLegacyPath = () => claimedLegacyImSettingsPath(paths.userDataDir(), paths.ownerId());

  function readImDefaultSettings(channel?: ImDefaultSettingsChannel): ImDefaultSettings {
    const scoped = paths.scopedFile();
    if (imSettingsPathExists(scoped)) return scopedStore.readImDefaultSettings(channel);
    const legacy = claimedLegacyPath();
    const settings = legacy ? readImSettingsDocument(legacy) : null;
    if (!settings || imSettingsPathExists(scoped)) return scopedStore.readImDefaultSettings(channel);
    return cloneSettings(channel ? settings.value.channels[channel] : settings.value.global);
  }

  function prepareWrite(): void {
    const legacy = claimedLegacyPath();
    if (!legacy) return;
    const scoped = paths.scopedFile();
    if (!imSettingsPathExists(scoped)) {
      const settings = readImSettingsDocument(legacy);
      if (!settings) return;
      const staged = `${scoped}.${randomUUID()}.tmp`;
      const fd = fs.openSync(staged, 'wx', 0o600);
      try {
        try {
          fs.writeFileSync(fd, JSON.stringify(settings.raw));
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        try { fs.linkSync(staged, scoped); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      } finally {
        fs.rmSync(staged, { force: true });
      }
    }
    retireLegacyImSettings(legacy, scoped);
  }

  return {
    readImDefaultSettings,
    readImDefaultSettingsState: (channel?: ImDefaultSettingsChannel) => imDefaultSettingsState(readImDefaultSettings(channel)),
    previewImDefaultSettingsChange: (patch: ImDefaultSettingsPatch, channel?: ImDefaultSettingsChannel) => {
      const current = readImDefaultSettings(channel);
      return { current, next: mergeSettingsPatch(current, patch) };
    },
    previewImDefaultSettingsReset: (channel?: ImDefaultSettingsChannel) => ({
      current: readImDefaultSettings(channel), next: cloneSettings(IM_DEFAULT_SETTINGS),
    }),
    writeImDefaultSettingsPatchAtomic: scopedStore.writeImDefaultSettingsPatchAtomic,
    resetImDefaultSettingsAtomic: scopedStore.resetImDefaultSettingsAtomic,
  };
}

export const __testing = {
  normalize: normalizeSettings,
  normalizeDocument,
};

function routeIdentityChanged(
  current: { model: string; providerId: string | null; agentDeviceId?: string | null } | undefined,
  next: { model: string; providerId: string | null; agentDeviceId?: string | null } | undefined,
): boolean {
  if (!current || !next) return Boolean(current) !== Boolean(next);
  return (
    current.model !== next.model ||
    (current.providerId ?? null) !== (next.providerId ?? null) ||
    (current.agentDeviceId ?? null) !== (next.agentDeviceId ?? null)
  );
}

function concreteRouteChanged(
  current: ImDefaultSettings,
  patch: ImDefaultSettingsPatch,
): boolean {
  if (patch.agentKind !== undefined && patch.agentKind !== current.agentKind) {
    return true;
  }
  if (!patch.agents) return false;
  for (const key of ['claude-code', 'codex', 'pi', 'acp'] as const) {
    if (!Object.hasOwn(patch.agents, key)) continue;
    if (routeIdentityChanged(current.agents[key], patch.agents[key])) {
      return true;
    }
  }
  return false;
}

function mergeSettingsPatch(
  current: ImDefaultSettings,
  patch: ImDefaultSettingsPatch,
): ImDefaultSettings {
  const clearGroupOnConcreteRouteChange =
    patch.modelGroup === undefined && concreteRouteChanged(current, patch);
  return normalizeSettings({
    ...current,
    ...patch,
    ...(clearGroupOnConcreteRouteChange ? { modelGroup: null } : {}),
    agents: patch.agents ? { ...current.agents, ...patch.agents } : current.agents,
  });
}

function documentOverrides(
  next: ImDefaultSettingsDocument,
  defaults: ImDefaultSettingsDocument,
): Record<string, unknown> {
  const overrides: Record<string, unknown> = {};
  const global = settingsOverrides(next.global, defaults.global);
  if (Object.keys(global).length > 0) overrides.global = global;

  const channels: Partial<Record<ImDefaultSettingsChannel, Record<string, unknown>>> = {};
  for (const channel of IM_DEFAULT_SETTINGS_CHANNELS) {
    const channelOverrides = settingsOverrides(next.channels[channel], defaults.channels[channel]);
    if (Object.keys(channelOverrides).length > 0) channels[channel] = channelOverrides;
  }
  if (Object.keys(channels).length > 0) overrides.channels = channels;

  if (Object.keys(overrides).length === 0) return overrides;

  overrides.schemaVersion = SETTINGS_SCHEMA_VERSION;

  overrides.agentKind = next.global.agentKind;
  overrides.agents = next.global.agents;

  return overrides;
}

function settingsOverrides(
  value: ImDefaultSettings,
  defaults: ImDefaultSettings,
): Record<string, unknown> {
  const overrides: Record<string, unknown> = {};
  if (value.agentKind !== defaults.agentKind) overrides.agentKind = value.agentKind;
  if (value.permissionMode !== defaults.permissionMode) {
    overrides.permissionMode = value.permissionMode;
  }
  if (value.groupPermissionMode !== defaults.groupPermissionMode) {
    overrides.groupPermissionMode = value.groupPermissionMode;
  }
  if (value.modelGroup) overrides.modelGroup = value.modelGroup;
  const agents: Partial<Record<ImDefaultAgentKind, ImDefaultAgentSettings | ImDefaultPluginEngineSettings>> = {};
  for (const agentKind of ['claude-code', 'codex', 'pi'] as const) {
    if (!agentSettingsEqual(value.agents[agentKind], defaults.agents[agentKind])) {
      agents[agentKind] = value.agents[agentKind];
    }
  }
  if (value.agents.acp) {
    agents.acp = value.agents.acp;
  }
  if (Object.keys(agents).length > 0) overrides.agents = agents;
  return overrides;
}

function settingsCustomizedKeys(value: ImDefaultSettings, defaults: ImDefaultSettings): string[] {
  const keys: string[] = [];
  if (value.agentKind !== defaults.agentKind) keys.push('agentKind');
  if (value.permissionMode !== defaults.permissionMode) keys.push('permissionMode');
  if (value.groupPermissionMode !== defaults.groupPermissionMode) {
    keys.push('groupPermissionMode');
  }
  if (value.modelGroup) keys.push('modelGroup');
  for (const agentKind of ['claude-code', 'codex', 'pi'] as const) {
    if (!agentSettingsEqual(value.agents[agentKind], defaults.agents[agentKind])) {
      keys.push(`agents.${agentKind}`);
    }
  }
  if (value.agents.acp) keys.push('agents.acp');
  return keys;
}

function agentSettingsEqual(a: ImDefaultAgentSettings, b: ImDefaultAgentSettings): boolean {
  return (a.agentDeviceId ?? null) === (b.agentDeviceId ?? null)
    && a.providerId === b.providerId && a.model === b.model && a.effort === b.effort;
}

function cloneSettings(settings: ImDefaultSettings): ImDefaultSettings {
  return {
    agentKind: settings.agentKind,
    permissionMode: settings.permissionMode,
    groupPermissionMode: settings.groupPermissionMode,
    ...(settings.modelGroup ? { modelGroup: settings.modelGroup } : {}),
    agents: {
      'claude-code': { ...settings.agents['claude-code'] },
      codex: { ...settings.agents.codex },
      pi: { ...settings.agents.pi },
      ...(settings.agents.acp ? { acp: { ...settings.agents.acp } } : {}),
    },
  };
}

export function createHostImDefaultsStore(filePath: () => string) {
  return createOverrideSettingsFile<Record<string, unknown>>({
    filePath,
    defaults: {}, normalize: raw => raw as Record<string, unknown>,
    validateOverrides: raw => { inspectNormalizeDocument(raw); },
    maxBytes: 64 * 1024, preserveUnreadableFile: true, logLoadedValue: false,
    log, label: 'im-default',
  });
}
export function interpretHostImDefaults(raw: Record<string, unknown>) { return normalizeDocument(raw); }
