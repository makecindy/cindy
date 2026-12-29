import { captureSetupExecution, type SetupExecution, type SetupCheck } from './setupExecutionCore.js';
import type { SetupActionScope } from './setupMigrationActionsCore.js';
import { isDeepStrictEqual } from 'node:util';
import type { LockedPublication } from '../maker-host/override-settings-file.js';
import { randomUUID } from 'node:crypto';
import { throwIpcError } from '../utils/ipcValidate.js';

import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import {
  SETUP_SNAPSHOT_VERSION,
  parseSetupSnapshot,
  parseSetupSnapshotRequest,
  setupSnapshotCapsVersion,
  type InvokeResultPayload,
  type SetupSnapshot,
  type SetupSnapshotCaps,
  type SetupSnapshotPlugin,
  type SetupSnapshotRequest,
} from '@cindy/device-link';

import {
  SETUP_MIGRATION_SECRETS_KEY,
  type SetupMigrationApplyRequest,
  type SetupMigrationApplyResponse,
  type SetupMigrationChecklistItem,
  type SetupMigrationDismissRequest,
  type SetupMigrationFirstRunGuide,
  type SetupMigrationFirstRunGuideOptions,
  type SetupMigrationPlan,
  type SetupMigrationPreviewSummary,
  type SetupMigrationProgress,
  type SetupMigrationSource,
  type SetupMigrationState,
} from '../../shared/setupMigration.js';
import type { GhostInstallConsentPrompt } from '../cindy-brain/ghostInstallConsent.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import { applySetupPlan, consentFingerprint, isRendererOwnedKey, type SetupApplyDeps } from './apply.js';
import {
  buildSetupPlan,
  type SetupPlanInputs,
  type TargetCatalogFact,
  type TargetGhostFact,
} from './plan.js';
import type { SetupSettingsGroup } from './settingsGroups.js';
import { collectSetupSnapshot, type SetupSnapshotSourceDeps } from './snapshot.js';
import { isSetupTransferCancelled } from './transfer.js';
import { setupTransferKeys, type SetupTransferApplyDeps } from './transferApply.js';
import type { SetupPreviewSkill, TargetSkillFact } from './setupLocalSkillPortsCore.js';
import { isSetupHostSettings, isSetupHostSkill, SETUP_PROFILE_WRITERS } from './setupWindowHandoffCore.js';

function stringList(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) throwIpcError('INVALID_PARAMS', 'Invalid setup selection');
  return value
    .filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length <= 600)
    .slice(0, max);
}

function parseApplyRequest(raw: unknown): SetupMigrationApplyRequest {
  if (!raw || typeof raw !== 'object') throwIpcError('INVALID_PARAMS', 'Invalid setup selection');
  const value = raw as Record<string, unknown>;
  if (typeof value.planId !== 'string' || value.planId.length === 0 || value.planId.length > 64) {
    throwIpcError('INVALID_PARAMS', 'Invalid setup selection');
  }
  return {
    planId: value.planId,
    keys: stringList(value.keys, 2000),
    approvedPluginKeys: stringList(value.approvedPluginKeys, 400),
  };
}

const PLAN_TTL_MS = 30 * 60_000;
const MAX_PLANS = 4;
const SNAPSHOT_CACHE_TTL_MS = 60_000;
const MAX_CACHED_SNAPSHOTS = 3;
const MAX_FIRST_SIGN_IN_SOURCES = 3;
const HOST_OWNED_SETTINGS_GROUPS: ReadonlySet<string> = new Set(['memory', 'auxiliaryModels', ...SETUP_PROFILE_WRITERS]);

export interface SetupDeviceFact {
  deviceId: string;
  name: string;
  platform: string;
  online: boolean;
  remoteControlEnabled: boolean;
  controlEnabled: boolean;
  isSelf: boolean;
  lastSeenAt: string | null;
}

export interface PersistedSetupMigrationState {
  lastRun: {
    sourceDeviceId?: string; sourceName: string; finishedAt: number; checklist: SetupMigrationChecklistItem[];
    applyReceipt?: string;
  } | null;
  suggestionDismissed: boolean;
  pendingMigrationOffer?: boolean;
}

export interface SetupMigrationServiceDeps {
  platform: string;
  now(): number;
  ownerKey(): string | null;
  listDevices(): Promise<SetupDeviceFact[]>;
  invokeRemote(deviceId: string, request: SetupSnapshotRequest): Promise<unknown>;
  targetGhosts(): TargetGhostFact[];
  catalog(plugins: SetupSnapshotPlugin[]): Promise<Map<string, TargetCatalogFact>>;
  marketNames(): Promise<Set<string>>;
  localSkills(wanted?: readonly SetupPreviewSkill[]): Promise<Map<string, TargetSkillFact>>;
  mcpIds(): Promise<Set<string>>;
  providerIds(): Promise<Set<string>>;
  builtinTools(): Promise<Map<string, { enabled: boolean; userSet: boolean }>>;
  access(): { remoteControlEnabled: boolean; keepAwake: boolean };
  builtinKeys(): ReadonlySet<string>;
  pluginSecretsComplete?(): ReadonlySet<string>;
  sshHostIds(): Promise<Set<string>>;
  connectedBuiltinOAuthIds?(): Promise<Set<string>>;
  settingsGroups: readonly SetupSettingsGroup[];
  hostClient?: boolean;
  executionRoot?(): string;
  executionWriter?(): void;
  executionReclaim?(): Promise<void>;
  apply: Omit<SetupApplyDeps, 'windowPrompt' | 'assertCurrent' | 'settingsGroup' | 'transfer'>;
  transfer(deviceId: string): SetupTransferApplyDeps;
  readState(): PersistedSetupMigrationState;
  updateState?(edit: (current: PersistedSetupMigrationState) => PersistedSetupMigrationState | null,
    check: () => void, publishLocked?: LockedPublication): Promise<unknown>;
  writeState(next: PersistedSetupMigrationState): Promise<void>;
  checklistItemDone(item: SetupMigrationChecklistItem): boolean | null | Promise<boolean | null>;
  createChecklistDoneChecker?(): (item: SetupMigrationChecklistItem) => boolean | null | Promise<boolean | null>;
  looksNew(): Promise<boolean>;
  legacyMigrated(): boolean;
  source: SetupSnapshotSourceDeps;
}

interface StoredPlan {
  plan: SetupMigrationPlan;
  snapshot: SetupSnapshot;
  owner: string;
  senderId: number;
  expiresAt: number;
  applying: boolean;
  continuation?: object;
  authorize?: (planId: string) => Promise<SetupCheck>;
  execute?: Awaited<ReturnType<typeof captureSetupExecution>>;
  recapture?: () => ReturnType<typeof captureSetupExecution>;
  scope?: SetupActionScope;
}

export function isSetupMigrationSourceCandidate(device: SetupDeviceFact): boolean {
  return !device.isSelf && !isMobilePlatform(device.platform);
}

export function isSetupSnapshotWorthMigrating(snapshot: SetupSnapshot): boolean {
  return (
    snapshot.plugins.some((plugin) => plugin.source === 'market' || plugin.source === 'custom-market')
    || snapshot.skills.length > 0
    || snapshot.providers.length > 0
    || (snapshot.hints.builtinOAuthProviders?.length ?? 0) > 0
    || snapshot.mcpServers.length > 0
    || snapshot.sshHosts.length > 0
    || snapshot.hints.builtinKeys.length > 0
    || snapshot.hints.imChannels.length > 0
  );
}

function summarizeSnapshot(source: SetupMigrationSource, snapshot: SetupSnapshot): SetupMigrationPreviewSummary {
  return {
    deviceId: source.deviceId,
    name: source.name,
    platform: source.platform,
    plugins: snapshot.plugins.filter((plugin) => plugin.source === 'market' || plugin.source === 'custom-market').length,
    skills: snapshot.skills.length,
    providers: snapshot.providers.length + (snapshot.hints.builtinOAuthProviders?.length ?? 0),
    mcpServers: snapshot.mcpServers.length,
    sshHosts: snapshot.sshHosts.length,
    settings: snapshot.settings.length,
  };
}

function toSource(device: SetupDeviceFact): SetupMigrationSource {
  const unavailable = !device.online
    ? 'offline'
    : !device.remoteControlEnabled
      ? 'remote-control-off'
      : !device.controlEnabled
        ? 'control-disabled'
        : undefined;
  return {
    deviceId: device.deviceId,
    name: device.name,
    platform: device.platform,
    online: device.online,
    lastSeenAt: device.lastSeenAt,
    ...(unavailable ? { unavailable } : {}),
  };
}

function setupError(code: Parameters<typeof createIpcError>[0], message: string): never {
  throw createIpcError(code, message);
}

export function unwrapSetupSnapshotReply(reply: InvokeResultPayload): unknown {
  if (reply.ok) return reply.result;
  const { code, message } = reply.error;
  if (code === 'IPC_ERROR' && message.startsWith('[SETUP_SOURCE_UNAVAILABLE]')) {
    setupError('SETUP_SOURCE_UNAVAILABLE', 'The source could not provide its settings');
  }
  throw Object.assign(new Error('Snapshot unavailable'), { code });
}

function snapshotReadError(error: unknown): never {
  const code = (error as { code?: unknown } | null)?.code;
  switch (code) {
    case 'CHANNEL_NOT_ALLOWED':
    case 'UNSUPPORTED_CAPABILITY':
      setupError('SETUP_SOURCE_OUTDATED', 'Update Cindy on the other computer');
    case 'SETUP_LOCAL_CONNECTION_UNAVAILABLE':
      setupError(code, 'This computer could not connect for migration');
    case 'DEVICE_OFFLINE':
    case 'INVOKE_TIMEOUT':
    case 'REMOTE_DISABLED':
    case 'ACCESS_REVOKED':
    case 'SETUP_SOURCE_UNAVAILABLE':
      setupError('SETUP_SOURCE_UNAVAILABLE', 'The other computer could not provide its settings');
    default:
      setupError('SETUP_READ_FAILED', 'Could not read settings. Try again');
  }
}

type Reader = Pick<SetupMigrationServiceDeps, 'now' | 'ownerKey' | 'listDevices' | 'invokeRemote'
  | 'readState' | 'legacyMigrated' | 'looksNew'> & (
    Pick<SetupMigrationServiceDeps, 'updateState' | 'writeState'> |
    Required<Pick<SetupMigrationServiceDeps, 'updateState'>>
  );

export function createSetupMigrationReader(deps: Reader) {
  const snapshotCache = new Map<string, { owner: string; snapshot: SetupSnapshot; expiresAt: number }>();

  const requireOwner = (): string => {
    const owner = deps.ownerKey();
    if (!owner) setupError('PRECONDITION_FAILED', 'Sign in before setting up this computer');
    return owner;
  };

  function requireCurrent(owner: string, check?: () => void) {
    check?.();
    if (deps.ownerKey() !== owner) setupError('SETUP_PLAN_EXPIRED', 'The signed-in account changed');
  }
  async function updateState(edit: (state: PersistedSetupMigrationState) => PersistedSetupMigrationState | null, check: () => void) {
    check();
    if (deps.updateState) await deps.updateState(edit, check);
    else {
      const next = edit(deps.readState());
      if (next && 'writeState' in deps) await deps.writeState(next);
    }
  }

  const cacheSnapshot = (deviceId: string, owner: string, snapshot: SetupSnapshot) => {
    const now = deps.now();
    for (const [id, entry] of snapshotCache) {
      if (entry.expiresAt <= now || entry.owner !== owner) snapshotCache.delete(id);
    }
    snapshotCache.set(deviceId, { owner, snapshot, expiresAt: now + SNAPSHOT_CACHE_TTL_MS });
    while (snapshotCache.size > MAX_CACHED_SNAPSHOTS) {
      const oldest = snapshotCache.keys().next().value;
      if (oldest === undefined) break;
      snapshotCache.delete(oldest);
    }
  };

  const consumeCachedSnapshot = (deviceId: string, owner: string): SetupSnapshot | null => {
    const entry = snapshotCache.get(deviceId);
    snapshotCache.delete(deviceId);
    if (!entry || entry.owner !== owner || entry.expiresAt <= deps.now()) return null;
    return entry.snapshot;
  };

  async function readSnapshot(deviceId: string, check?: () => void): Promise<SetupSnapshot> {
    check?.();
    let caps: unknown;
    try {
      caps = await deps.invokeRemote(deviceId, { action: 'caps' });
    } catch (error) {
      snapshotReadError(error);
    }
    check?.();
    if (setupSnapshotCapsVersion(caps) < SETUP_SNAPSHOT_VERSION) {
      setupError('SETUP_SOURCE_OUTDATED', 'Update Cindy on the other computer');
    }
    let raw: unknown;
    try {
      raw = await deps.invokeRemote(deviceId, { action: 'snapshot' });
    } catch (error) {
      snapshotReadError(error);
    }
    try {
      return parseSetupSnapshot(raw);
    } catch {
      setupError('SETUP_SNAPSHOT_INVALID', 'The other computer sent an unreadable snapshot');
    }
  }

  async function sources(check?: () => void): Promise<SetupMigrationSource[]> {
    const owner = requireOwner();
    check?.();
    const devices = await deps.listDevices();
    requireCurrent(owner, check);
    return devices
      .filter(isSetupMigrationSourceCandidate)
      .map(toSource)
      .sort((a, b) => {
        if (!a.unavailable !== !b.unavailable) return a.unavailable ? 1 : -1;
        return (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? '');
      });
  }

  async function readPreview(deviceId: string, options?: { forceRefresh?: boolean }, scope?: SetupActionScope) {
    const owner = requireOwner();
    const device = (await deps.listDevices()).find(
      (candidate) => candidate.deviceId === deviceId && isSetupMigrationSourceCandidate(candidate),
    );
    const check = () => requireCurrent(owner, scope?.assertCurrent);
    check();
    if (!device) setupError('NOT_FOUND', 'This computer is no longer on your account');
    if (toSource(device).unavailable) {
      setupError('SETUP_SOURCE_UNAVAILABLE', 'This computer is not available for migration');
    }
    if (options?.forceRefresh) snapshotCache.delete(deviceId);
    const cached = options?.forceRefresh ? null : consumeCachedSnapshot(deviceId, owner);
    const snapshot = cached ?? (await readSnapshot(deviceId, check));
    check();
    return { device, snapshot, owner };
  }

  async function probeOtherComputers(owner: string, check?: () => void): Promise<{
    allSources: SetupMigrationSource[];
    retrySources: SetupMigrationSource[];
    recommended: SetupMigrationPreviewSummary | null;
  }> {
    let allSources: SetupMigrationSource[] = [];
    const retrySources: SetupMigrationSource[] = [];
    try {
      allSources = await sources(check);
      const readableAll = allSources.filter((source) => !source.unavailable);
      const readableToProbe = readableAll.slice(0, MAX_FIRST_SIGN_IN_SOURCES);
      for (const source of allSources) {
        if (source.unavailable) retrySources.push(source);
      }
      retrySources.push(...readableAll.slice(MAX_FIRST_SIGN_IN_SOURCES));
      for (const source of readableToProbe) {
        let snapshot: SetupSnapshot;
        try {
          snapshot = await readSnapshot(source.deviceId, check);
          check?.();
        } catch (error) {
          check?.();
          const code = (error as { code?: unknown } | null)?.code;
          retrySources.push(code === 'SETUP_SOURCE_UNAVAILABLE' ? { ...source, unavailable: 'offline' } : source);
          continue;
        }
        if (deps.ownerKey() !== owner) return { allSources: [], retrySources: [], recommended: null };
        cacheSnapshot(source.deviceId, owner, snapshot);
        if (isSetupSnapshotWorthMigrating(snapshot)) {
          return { allSources, retrySources, recommended: summarizeSnapshot(source, snapshot) };
        }
      }
    } catch {
    }
    return { allSources, retrySources, recommended: null };
  }

  async function decideFirstRunGuide(options?: SetupMigrationFirstRunGuideOptions, scope?: SetupActionScope, committed?: () => void): Promise<SetupMigrationFirstRunGuide> {
    const hidden: SetupMigrationFirstRunGuide = { show: false, migration: false, legacyMigrated: false };
    const owner = deps.ownerKey();
    if (!owner) return hidden;
    const persisted = deps.readState();
    const revision = dismissRevision;
    const check = () => {
      requireCurrent(owner, scope?.assertCurrent);
      if (revision !== dismissRevision) setupError('SETUP_PLAN_EXPIRED', 'Migration guide dismissed');
    };
    const record = async (patch: Partial<PersistedSetupMigrationState>) => {
      let written = false;
      await updateState(current => {
        if (JSON.stringify(current) !== JSON.stringify(persisted)) setupError('SETUP_PLAN_EXPIRED', 'Migration guide changed');
        written = true;
        return { ...current, ...patch };
      }, check);
      if (written) committed?.();
    };

    if (options?.recheck) {
      const { allSources, retrySources, recommended } = await probeOtherComputers(owner, check);
      check();
      if (deps.ownerKey() !== owner) return hidden;
      const migration = recommended !== null;
      const hasRetrySources = retrySources.length > 0;
      const hasOtherDesktops = migration || hasRetrySources;
      const reportedDesktops = migration ? allSources : retrySources;
      return {
        show: true,
        migration,
        legacyMigrated: deps.legacyMigrated(),
        hasOtherDesktops,
        ...(reportedDesktops.length > 0 ? { otherDesktops: reportedDesktops } : {}),
        recommendedSource: recommended,
      };
    }

    if (options?.pendingOnly) {
      if (!persisted.pendingMigrationOffer || persisted.lastRun) return hidden;
      if (!(await deps.looksNew())) {
        if (deps.ownerKey() === owner) {
          await record({ pendingMigrationOffer: false });
        }
        return hidden;
      }
      const { allSources, retrySources, recommended } = await probeOtherComputers(owner, check);
      check();
      if (deps.ownerKey() !== owner) return hidden;
      if (!recommended) {
        if (allSources.length > 0 && retrySources.length === 0) {
          await record({ pendingMigrationOffer: false });
        }
        return hidden;
      }
      const current = deps.readState();
      if (!current.pendingMigrationOffer || current.lastRun) return hidden;
      return {
        show: true,
        migration: true,
        legacyMigrated: false,
        hasOtherDesktops: true,
        recommendedSource: recommended,
        otherDesktops: allSources,
      };
    }

    if (persisted.lastRun || persisted.suggestionDismissed) return hidden;
    const legacyMigrated = deps.legacyMigrated();
    if (!legacyMigrated && !(await deps.looksNew())) return hidden;
    const { allSources, retrySources, recommended } = await probeOtherComputers(owner, check);
      check();
    if (deps.ownerKey() !== owner) return hidden;
    const migration = recommended !== null;
    const hasRetrySources = retrySources.length > 0;
    const hasOtherDesktops = migration || hasRetrySources;
    const reportedDesktops = migration ? allSources : retrySources;
    await record({
      suggestionDismissed: true,
      pendingMigrationOffer: !migration && hasRetrySources,
    });
    return {
      show: true,
      migration,
      legacyMigrated,
      ...(hasOtherDesktops ? { hasOtherDesktops: true, otherDesktops: reportedDesktops } : {}),
      ...(recommended ? { recommendedSource: recommended } : {}),
    };
  }

  let dismissRevision = 0;
  const standalone = {};
  const firstRuns = new WeakMap<object, {
    key: string; committed: boolean; answer: Promise<SetupMigrationFirstRunGuide>;
  }>();

  function firstRunGuide(options?: SetupMigrationFirstRunGuideOptions, scope?: SetupActionScope, committed?: () => void): Promise<SetupMigrationFirstRunGuide> {
    const hidden = () => ({ show: false, migration: false, legacyMigrated: false });
    if (options?.recheck || options?.pendingOnly) return decideFirstRunGuide(options, scope, committed).catch(hidden);
    const document = scope?.document ?? standalone;
    const key = JSON.stringify([deps.ownerKey(), scope?.generation, dismissRevision]);
    let flight = firstRuns.get(document);
    if (!flight || flight.key !== key) {
      const fresh = { key, committed: false, answer: Promise.resolve<SetupMigrationFirstRunGuide>(hidden()) };
      fresh.answer = decideFirstRunGuide(undefined, scope, () => { fresh.committed = true; }).catch(hidden).finally(() => {
        if (firstRuns.get(document) === fresh) firstRuns.delete(document);
      });
      firstRuns.set(document, fresh);
      flight = fresh;
    }
    const selected = flight;
    return selected.answer.then(answer => { if (selected.committed) committed?.(); return answer; });
  }

  return { firstRunGuide, sources, readPreview, requireOwner, requireCurrent, updateState,
    invalidateGuide() { dismissRevision++; } };
}

export function createSetupMigrationService(deps: SetupMigrationServiceDeps) {
  const { firstRunGuide, sources, readPreview, requireOwner, requireCurrent, updateState, invalidateGuide } =
    createSetupMigrationReader(deps);
  const plans = new Map<string, StoredPlan>();

  const prune = () => {
    const now = deps.now();
    for (const [id, stored] of plans) {
      if (stored.expiresAt <= now && !stored.applying) plans.delete(id);
    }
    while (plans.size > MAX_PLANS) {
      const oldest = [...plans.entries()].find(([, stored]) => !stored.applying && !stored.continuation);
      if (!oldest) break;
      plans.delete(oldest[0]);
    }
  };

  async function preview(
    deviceId: string,
    senderId: number,
    options?: { forceRefresh?: boolean },
    scope?: SetupActionScope,
  ): Promise<SetupMigrationPlan> {
    const { device, snapshot, owner } = await readPreview(deviceId, options, scope);
    return buildPreview(device, snapshot, owner, senderId, scope);
  }

  async function buildPreview(device: Pick<SetupDeviceFact, 'deviceId' | 'name'>, snapshot: SetupSnapshot,
    owner: string, senderId: number, scope?: SetupActionScope, authorize?: StoredPlan['authorize'],
    targetSkills?: SetupPlanInputs['localSkills']) {
    const check = () => requireCurrent(owner, scope?.assertCurrent);
    check();
    if (deps.executionRoot) {
      await deps.executionReclaim?.().catch(() => {});
      check();
    }
    const recapture = deps.executionRoot ? () => captureSetupExecution(deps.executionRoot!, check,
      () => deps.ownerKey() === owner ? deps.readState().lastRun?.applyReceipt ?? null : setupError('SETUP_PLAN_EXPIRED', 'The signed-in account changed'),
      deps.executionWriter) : undefined;
    const execute = await recapture?.();
    check();
    if (deps.hostClient && deps.executionRoot && !authorize) setupError('SETUP_PLAN_EXPIRED', 'Original window required');
    if (authorize && !execute) setupError('PRECONDITION_FAILED', 'Migration storage unavailable');
    const { deviceId } = device;
    const installable = snapshot.plugins.filter((plugin) => plugin.pluginId !== null);
    const [catalog, marketNames, localSkills, mcpIds, providerIds, builtinTools, sshHostIds, connectedBuiltinOAuthIds] = await Promise.all([
      deps.catalog(installable).catch(() => new Map<string, TargetCatalogFact>()),
      deps.marketNames().catch(() => new Set<string>()),
      targetSkills === undefined ? deps.localSkills(snapshot.skills).catch(() => null) : targetSkills,
      deps.mcpIds().catch(() => new Set<string>()),
      deps.providerIds().catch(() => new Set<string>()),
      deps.builtinTools().catch(() => new Map<string, { enabled: boolean; userSet: boolean }>()),
      snapshot.sshHosts.length > 0
        ? deps.sshHostIds().catch(() => new Set(snapshot.sshHosts.map((host) => host.id)))
        : Promise.resolve(new Set<string>()),
      deps.connectedBuiltinOAuthIds?.().catch(() => new Set<string>()) ?? Promise.resolve(new Set<string>()),
    ]);
    check();
    let builtinKeys: ReadonlySet<string>;
    try {
      builtinKeys = deps.builtinKeys();
    } catch {
      builtinKeys = new Set(snapshot.hints.builtinKeys);
    }
    let pluginSecretsComplete: ReadonlySet<string>;
    try {
      pluginSecretsComplete = deps.pluginSecretsComplete?.() ?? new Set<string>();
    } catch {
      pluginSecretsComplete = new Set<string>();
    }
    if (deps.ownerKey() !== owner) setupError('SETUP_PLAN_EXPIRED', 'The signed-in account changed');
    const settings = deps.settingsGroups.map((group) => {
      let customized: Record<string, unknown> = {};
      try {
        customized = group.settings.readCustomized();
      } catch {
        customized = {};
      }
      return { id: group.id, platforms: group.platforms, samePlatformOnly: group.samePlatformOnly, customized };
    });
    const planId = randomUUID();
    const plan = buildSetupPlan({
      planId,
      now: deps.now(),
      platform: deps.platform,
      source: { deviceId, name: device.name },
      snapshot,
      ghosts: deps.targetGhosts(),
      catalog,
      marketNames,
      localSkills,
      settings,
      mcpIds,
      providerIds,
      builtinTools,
      access: deps.access(),
      builtinKeys,
      pluginSecretsComplete,
      sshHostIds,
      connectedBuiltinOAuthIds,
    });
    prune();
    check();
    plans.set(planId, {
      scope, authorize, execute, recapture,
      plan,
      snapshot,
      owner,
      senderId,
      expiresAt: deps.now() + PLAN_TTL_MS,
      applying: false,
    });
    prune();
    return plan;
  }

  async function apply(
    request: SetupMigrationApplyRequest,
    senderId: number,
    windowPrompt: GhostInstallConsentPrompt,
    emit: (progress: SetupMigrationProgress) => void,
    continuation?: object,
    signal?: AbortSignal,
  ): Promise<SetupMigrationApplyResponse> {
    const owner = requireOwner();
    const stored = plans.get(request.planId);
    if (
      !stored ||
      stored.owner !== owner ||
      stored.senderId !== senderId ||
      stored.expiresAt <= deps.now() ||
      stored.continuation !== continuation
    ) {
      setupError('SETUP_PLAN_EXPIRED', 'Read the other computer again before applying');
    }
    stored.continuation = undefined;
    stored.scope?.assertCurrent();
    if (stored.applying) setupError('PRECONDITION_FAILED', 'This setup is already being applied');
    if (continuation && stored.execute) {
      stored.applying = true;
      try {
        stored.execute = await stored.recapture!();
      } catch (error) {
        stored.applying = false;
        plans.delete(request.planId);
        throw error;
      }
      stored.applying = false;
    }
    const known = new Set(planKeys(stored.plan));
    const keys = new Set(request.keys.filter((key) => known.has(key)));
    const consentKeys = new Set(
      stored.plan.plugins.filter((item) => item.consent && keys.has(item.key)).map((item) => item.key),
    );
    const approvedPluginKeys = new Set(request.approvedPluginKeys.filter((key) => consentKeys.has(key)));
    const check = () => {
      requireCurrent(owner, stored.scope?.assertCurrent);
      if (stored.expiresAt <= deps.now()) setupError('SETUP_PLAN_EXPIRED', 'Migration plan expired');
    };
    const perform = async (execution?: SetupExecution) => {
      check();
      let result: Awaited<ReturnType<typeof applySetupPlan>>;
      try {
        result = await applySetupPlan(
          { plan: stored.plan, snapshot: stored.snapshot, keys, approvedPluginKeys, signal, emit: progress => {
            if (stored.authorize) requireCurrent(owner, stored.scope?.assertDelivery);
            emit(progress);
          } },
          {
            ...deps.apply, execution,
            transfer: deps.transfer(stored.plan.source.deviceId),
            windowPrompt,
            settingsGroup: (id) => deps.hostClient && HOST_OWNED_SETTINGS_GROUPS.has(id)
              ? null : deps.settingsGroups.find((group) => group.id === id)?.settings ?? null,
            assertCurrent: check,
          },
        );
      } catch (error) {
        if (isSetupTransferCancelled(error)) {
          if (execution) await execution.cancel().catch(() => {});
          setupError('SETUP_TRANSFER_CANCELLED', 'Migration cancelled');
        }
        throw error;
      }
      if (execution) {
        await execution.check();
        check();
      }
      const current = deps.ownerKey() === owner ? deps.readState() : null;
      const priorChecklist =
        current?.lastRun?.sourceDeviceId === stored.plan.source.deviceId
          ? current.lastRun.checklist
          : [];
      const succeededKeys = new Set(
        result.results.filter((entry) => entry.outcome === 'done').map((entry) => entry.key),
      );
      const mergedInput: SetupMigrationChecklistItem[] = [];
      const seenIds = new Set<string>();
      for (const item of result.checklist) {
        const prior = priorChecklist.find((candidate) => candidate.id === item.id);
        mergedInput.push(prior?.done && !item.done && !item.sshAddedUnverified ? { ...item, done: true } : item);
        seenIds.add(item.id);
      }
      for (const prior of priorChecklist) {
        if (seenIds.has(prior.id)) continue;
        if (prior.kind === 'ssh-host' && prior.ref && succeededKeys.has(`ssh:${prior.ref}`)) continue;
        if (prior.kind === 'skill-manual' && prior.ref && succeededKeys.has(`skill:${prior.ref}`)) continue;
        mergedInput.push(prior);
        seenIds.add(prior.id);
      }
      const checklist = await evaluateChecklist(mergedInput);
      if (execution) {
        await execution.check();
        check();
      }
      if (deps.ownerKey() === owner && current) {
        const save = (prior: PersistedSetupMigrationState, applyReceipt?: string) => ({
          ...prior,
          pendingMigrationOffer: false,
          lastRun: {
            sourceDeviceId: stored.plan.source.deviceId,
            sourceName: stored.plan.source.name,
            finishedAt: deps.now(),
            checklist,
            ...(applyReceipt ? { applyReceipt } : {}),
          },
        });
        if (execution) {
          if (!deps.updateState) setupError('SETUP_PLAN_EXPIRED', 'Migration writer unavailable');
          await execution.finishSummary((publish, receipt) => deps.updateState!(prior => {
            if (!isDeepStrictEqual(prior.lastRun, current.lastRun)) {
              setupError('SETUP_PLAN_EXPIRED', 'Migration summary changed');
            }
            return save(prior, receipt);
          }, check, publish));
        } else await deps.writeState(save(current));
      }
      if (stored.authorize) requireCurrent(owner, stored.scope?.assertDelivery);
      return { ...result, checklist };
    };
    stored.applying = true;
    try {
      if (!stored.execute) return await perform();
      return await stored.execute(stored.plan.source.deviceId, async () => {
        check();
        const verify = await stored.authorize?.(request.planId);
        return async (finish, phase) => {
          check();
          if (verify) await verify(finish, phase);
          else finish?.();
          check();
        };
      }, perform);
    } finally {
      stored.applying = false;
      plans.delete(request.planId);
    }
  }

  async function evaluateChecklist(
    items: readonly SetupMigrationChecklistItem[],
  ): Promise<SetupMigrationChecklistItem[]> {
    if (items.length === 0 || items.every((item) => item.done)) return [...items];
    const check = deps.createChecklistDoneChecker?.() ?? deps.checklistItemDone;
    return Promise.all(
      items.map(async (item) => {
        if (item.done) return item;
        try {
          return (await check(item)) === true ? { ...item, done: true } : item;
        } catch {
          return item;
        }
      }),
    );
  }

  async function state(): Promise<SetupMigrationState> {
    const owner = deps.ownerKey();
    if (!owner) return { lastRun: null };
    const persisted = deps.readState();
    const lastRun = persisted.lastRun
      ? {
          sourceName: persisted.lastRun.sourceName,
          finishedAt: persisted.lastRun.finishedAt,
          checklist: await evaluateChecklist(persisted.lastRun.checklist),
        }
      : null;
    requireCurrent(owner);
    return {
      lastRun,
      ...(persisted.pendingMigrationOffer === true && !lastRun ? { pendingMigrationOffer: true } : {}),
    };
  }

  async function dismiss(request: SetupMigrationDismissRequest, scope?: SetupActionScope): Promise<SetupMigrationState> {
    const owner = requireOwner();
    const check = () => requireCurrent(owner, scope?.assertCurrent);
    check();
    invalidateGuide();
    await updateState(current => {
      if (request.kind === 'pending-offer') return { ...current, pendingMigrationOffer: false };
      if (request.kind === 'checklist') return { ...current, lastRun: null, suggestionDismissed: true, pendingMigrationOffer: false };
      if (!current.lastRun) return null;
      return { ...current, lastRun: { ...current.lastRun, checklist: current.lastRun.checklist.map(item =>
        item.id === request.id ? { ...item, done: true } : item) } };
    }, check);
    requireCurrent(owner, scope?.assertDelivery);
    const result = await state();
    requireCurrent(owner, scope?.assertDelivery);
    return result;
  }

  async function handleRemote(raw: unknown): Promise<SetupSnapshotCaps | SetupSnapshot> {
    const request = parseSetupSnapshotRequest(raw);
    if (request.action === 'caps') return { setupSnapshot: SETUP_SNAPSHOT_VERSION };
    requireOwner();
    return collectSetupSnapshot(deps.source);
  }

  function applyWindowRequest(raw: unknown, senderId: number, prompt: GhostInstallConsentPrompt,
    emit: (progress: SetupMigrationProgress) => void, continuation?: object, signal?: AbortSignal) {
    return apply(parseApplyRequest(raw), senderId, prompt, emit, continuation, signal);
  }

  function reserveHostPlan(raw: unknown, senderId: number) {
    let request: SetupMigrationApplyRequest;
    try {
      request = parseApplyRequest(raw);
    } catch {
      return null;
    }
    const owner = deps.ownerKey();
    const stored = plans.get(request.planId);
    if (!owner || !stored?.authorize || !stored.execute || stored.owner !== owner || stored.senderId !== senderId ||
        stored.applying || stored.continuation || stored.expiresAt <= deps.now() || !request.keys.length ||
        new Set(request.keys).size !== request.keys.length) return null;
    const { plan } = stored;
    const ready = (item: { key: string; state: string }) => item.state === 'ready';
    const secrets = plan.secrets?.state === 'ready' && request.keys.includes(SETUP_MIGRATION_SECRETS_KEY);
    const hosted = new Set([
      ...plan.skills.filter((item) => isSetupHostSkill(item)).map((item) => item.key),
      ...plan.settings.filter((item) => isSetupHostSettings(item)).map((item) => item.key),
      ...plan.plugins.filter(ready).map((item) => item.key),
      ...plan.sshHosts.filter(ready).map((item) => item.key),
      ...(secrets ? [SETUP_MIGRATION_SECRETS_KEY, ...[...plan.providers, ...plan.mcpServers].filter(ready).map((item) => item.key)] : []),
    ]);
    const transfers = new Set(setupTransferKeys(plan, new Set(request.keys)));
    const desktopTransfers = request.keys.some((key) => transfers.has(key) && !hosted.has(key));
    const keys = request.keys.filter((key) => hosted.has(key) && !(desktopTransfers && transfers.has(key)));
    if (!keys.length) return null;
    const restOf = (restKeys: readonly string[]) => restKeys.length ? {
      planId: request.planId, keys: [...restKeys],
      approvedPluginKeys: request.approvedPluginKeys.filter((key) => restKeys.includes(key)),
    } : null;
    const restKeys = request.keys.filter((key) => !keys.includes(key));
    let rest = restOf(restKeys);
    const approved = new Set(request.approvedPluginKeys);
    const approvedPlugins = (selected: readonly string[]) => plan.plugins.flatMap((item) =>
      item.consent && approved.has(item.key) && selected.includes(item.key)
        ? [{ key: item.key, consent: consentFingerprint(item.consent) }] : []);
    stored.scope?.assertCurrent();
    stored.applying = true;
    let settled = false;
    const hostRequest = {
      planId: request.planId, deviceId: stored.plan.source.deviceId, name: stored.plan.source.name,
      snapshot: structuredClone(stored.snapshot), keys, continues: rest !== null,
      approvedPlugins: approvedPlugins(keys),
      transferKeys: keys.filter((key) => transfers.has(key)),
    };
    return {
      request: hostRequest,
      get rest() { return rest; },
      deferToDesktop(moved: readonly string[]) {
        if (settled || !moved.length || moved.some((key) => !hostRequest.keys.includes(key)) ||
            moved.length >= hostRequest.keys.length) setupError('SETUP_PLAN_EXPIRED', 'Migration plan expired');
        hostRequest.keys = hostRequest.keys.filter((key) => !moved.includes(key));
        hostRequest.approvedPlugins = hostRequest.approvedPlugins.filter((entry) => hostRequest.keys.includes(entry.key));
        hostRequest.transferKeys = hostRequest.transferKeys.filter((key) => hostRequest.keys.includes(key));
        rest = restOf(request.keys.filter((key) => !hostRequest.keys.includes(key)));
        hostRequest.continues = true;
      },
      check() {
        requireCurrent(owner, stored.scope?.assertCurrent);
        if (settled || plans.get(request.planId) !== stored || stored.expiresAt <= deps.now()) {
          setupError('SETUP_PLAN_EXPIRED', 'Migration plan expired');
        }
      },
      settle(handed: boolean, continuing = false): object | undefined {
        if (settled) return undefined;
        settled = true;
        const current = plans.get(request.planId) === stored;
        if (handed && continuing && rest && current) {
          const token = {};
          stored.continuation = token;
          stored.applying = false;
          return token;
        }
        stored.applying = false;
        if (handed && current) plans.delete(request.planId);
        return undefined;
      },
    };
  }

  return { buildPreview, legacyMigrated: deps.legacyMigrated, looksNew: deps.looksNew,
    sources, preview, apply, applyWindowRequest, reserveHostPlan, refreshChecklist: evaluateChecklist, state, dismiss, firstRunGuide, handleRemote, isRendererOwnedKey };
}

export type SetupMigrationService = ReturnType<typeof createSetupMigrationService>;

export function planKeys(plan: SetupMigrationPlan): string[] {
  return [
    ...plan.plugins.map((item) => item.key),
    ...plan.skills.map((item) => item.key),
    ...plan.settings.map((item) => item.key),
    ...(plan.rendererPrefs ? [plan.rendererPrefs.key] : []),
    ...plan.providers.map((item) => item.key),
    ...plan.mcpServers.map((item) => item.key),
    ...plan.builtinTools.map((item) => item.key),
    ...plan.access.map((item) => item.key),
    ...(plan.secrets ? [plan.secrets.key] : []),
    ...plan.sshHosts.map((item) => item.key),
  ];
}
