import { remoteWorktreeProjectKey, worktreeModeForPreference, type WorktreeMode } from '@cindy/maker-shared/worktree-paths';
import {
  markRemoteDraftEngineManuallySelected, persistedDraftVendor, resetRemoteDraftEngineFollow, vendorAfterRemotePreferenceWrite,
} from '@/features/cc-agent/remoteDraftEngineFollow';
import { readNewTaskTeamDraft, type NewTaskTeamDraft } from '@/features/cc-agent/newTaskTeamDraft';

import { isSharedTaskPeer } from '@cindy/device-link';
import {
  isExpandedModelGroupId,
  sanitizeLocalDraftModelGroupSelection,
  sanitizeModelGroupSelection,
  type ModelGroupSelection,
} from '../../shared/modelGroups';
import { isPluginEngineEffort, isPluginEnginePermissionModeId, pluginEngineKeyFromProviderId } from '../../shared/pluginEngines';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare';
import { sanitizeAgentDeviceId } from '../../shared/agentDeviceId';
import { isSharedPermissionMode, resolvePermissionModeForOptions } from '@cindy/maker-shared/permission-mode';
import { withPluginEngineConfig, type PluginEngineSelection } from '@/lib/pluginEngineSelection';
import { useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';
import {
  sameAppDefaultModelOverlay,
  sameModelRoute,
  type AppDefaultModelOverlay,
  type AppDefaultModelSelection,
} from '../../shared/appDefaultModelSelection';
import type { BotModelRoute } from '../../shared/botModelChain';
import type { ModelRoute } from '@cindy/maker-shared/model-route';
import {
  recordHostDefaultsImportAction,
  runAsStorageEventSync,
  runWithHostDefaultsImportRecord,
} from './hostDefaultsImportReplay';

const SHARED_DEFAULTS_PATCH_KEYS: ReadonlySet<keyof NewMakerDraft> = new Set([
  'vendor',
  'localBuiltinVendor',
  'lastByVendor',
  'modelChosenByVendor',
  'fastModeByModel',
  'effortByModel',
  'permissionMode',
  'modelGroup',
  'pluginModel',
  'pluginEngine',
  'remoteModelChoice',
  'agentDeviceId',
  'agentDeviceName',
  'sourcePinned',
  'pluginEngineSourcePinned',
  'remoteTargetSourcePinned',
  'defaultTupleCustomized',
  'defaultTupleSelectionCustomized',
]);

function extractSharedDefaultsPatch(patch: Partial<NewMakerDraft>): Partial<NewMakerDraft> | null {
  const out: Partial<NewMakerDraft> = {};
  let hasAny = false;
  for (const key of Object.keys(patch) as Array<keyof NewMakerDraft>) {
    if (!SHARED_DEFAULTS_PATCH_KEYS.has(key)) continue;
    (out as Record<string, unknown>)[key] = structuredClone(patch[key]);
    hasAny = true;
  }
  return hasAny ? out : null;
}

import type { MakerVendor } from '@/lib/ccAgent.types';
import { isSelectableVendor, type SelectableVendor } from '@/lib/agentVendors';
import type { Effort, PermissionMode } from '@/lib/userPreferences.types';
import { getDefaultModelForVendor } from '@/lib/modelDefinitions';
import { isKnownProductDefaultTupleIdentity } from '@/lib/newMakerDefaultTuple';
import type { OrcaWorkerPermissionMode } from '../../shared/orca-worker-permission-mode';
import { normalizeWorkingDirForStorage, workingDirEquals } from '../../shared/workingDir';
import { getManagedWorktreeBasePath } from '../../shared/managedWorktreePaths';

const STORAGE_KEY = 'xdt:newMakerDraft:v1';
const TEAM_STORAGE_KEY = 'xdt:newMakerTeamDraft:v1';
let activeDataOwnerId: string | null = null;

function ownerStorageKey(key: string): string {
  return activeDataOwnerId ? `${key}:${encodeURIComponent(activeDataOwnerId)}` : key;
}

function storageKey(): string {
  return ownerStorageKey(STORAGE_KEY);
}

export interface VendorPrefs {
  model: string;
  modelSelectionPending?: true;
  effort: Effort;
  permissionMode: PermissionMode;
  permissionModeCustomized?: boolean;
  planMode: boolean;
  providerId?: string | null;
}

export interface CollabWorkerConfig {
  role: string;
  botId?: string;
  model: string;
  modelGroup?: string;
  routeTaskEffort?: string | null;
  effort?: Effort;
  fast?: boolean | 'ultrafast';
  providerId?: string | null;
  initialTask?: string;
  workerPermissionMode?: OrcaWorkerPermissionMode;
  followsWorkerPermissionDefault?: true;
  executionDeviceId?: string;
  executionWorkingDir?: string;
  agentDeviceId?: string | null;
}

export interface CollabDraft {
  enabled: boolean;
  worker: 'cc' | 'codex' | 'pi' | 'acp';
  workerConfig?: CollabWorkerConfig;
  team?: NewTaskTeamDraft;
}

export interface NewMakerDraft {
  vendor: MakerVendor;
  workingDir: string | null;
  explicitNoProject: boolean;
  remoteHostId: string | null;
  deviceLinkDeviceId: string | null;
  deviceLinkDeviceName: string | null;
  agentDeviceId: string | null;
  agentDeviceName: string | null;
  remoteModelChoice?: {
    deviceId: string;
    deviceName?: string;
    vendor: MakerVendor;
    model: string;
    providerId: string;
    effort: Effort;
    fastMode: boolean | 'ultrafast';
    sourcePinned?: boolean;
  };
  localBuiltinVendor?: SelectableVendor;
  collab: CollabDraft;
  worktreeEnabled: boolean;
  worktreePreferenceCustomized: boolean;
  worktreeMode?: WorktreeMode;
  worktreeOnDemandByProject?: Record<string, boolean>;
  worktreeEnabledByProject?: Record<string, boolean>;
  fastModeByModel: Record<string, boolean | 'ultrafast'>;
  effortByModel: Record<string, Effort>;
  extraDirs: string[];
  writableDirs: string[];
  lastByVendor: Record<MakerVendor, VendorPrefs>;
  modelChosenByVendor: Partial<Record<MakerVendor, boolean>>;
  defaultTupleCustomized: boolean;
  newChatDefaultPermissionMode?: 'auto' | 'bypassPermissions' | null;
  newBotDefaultPermissionMode?: 'auto' | 'bypassPermissions' | null;
  permissionMode: PermissionMode | null;
  defaultTupleSelectionCustomized: boolean;
  pluginModel: { pluginId: string; modelId: string } | null;
  modelGroup: ModelGroupSelection | null;
  sourcePinned: boolean;
  remoteTargetSourcePinned?: boolean;
  pluginEngine: PluginEngineSelection | null;
  pluginEngineSourcePinned?: boolean;
}

function defaultVendorPrefs(vendor: MakerVendor): VendorPrefs {
  if (vendor === 'pi') {
    return {
      model: 'claude-sonnet-5',
      effort: 'high',
      permissionMode: 'auto',
      permissionModeCustomized: false,
      planMode: false,
      providerId: null,
    };
  }
  if (vendor === 'codex') {
    return {
      model: getDefaultModelForVendor('codex').id,
      effort: 'high',
      permissionMode: 'auto',
      permissionModeCustomized: false,
      planMode: false,
      providerId: null,
    };
  }
  return {
    model: getDefaultModelForVendor('cc').id,
    effort: 'medium',
    permissionMode: 'auto',
    permissionModeCustomized: false,
    planMode: false,
    providerId: null,
  };
}

function defaultCollab(): CollabDraft {
  return { enabled: false, worker: 'codex' };
}

const DEFAULT_WORKTREE_ENABLED = false;

const ALL_BUILTIN_VENDORS = ['cc', 'pi', 'codex', 'orca'] as const;

const BUILTIN_VENDOR_PERMISSION_MODES: Record<MakerVendor, readonly PermissionMode[]> = {
  cc: ['ask', 'acceptEdits', 'auto', 'bypassPermissions'],
  orca: ['ask', 'acceptEdits', 'auto', 'bypassPermissions'],
  codex: ['ask', 'auto', 'bypassPermissions'],
  pi: ['ask', 'auto', 'bypassPermissions'],
};

export function resolveBuiltinVendorPermissionMode(
  vendor: MakerVendor,
  preferred: PermissionMode | null | undefined,
  supportedIds?: readonly string[],
): PermissionMode {
  const options = supportedIds && supportedIds.length > 0
    ? supportedIds
    : BUILTIN_VENDOR_PERMISSION_MODES[vendor];
  return resolvePermissionModeForOptions(preferred, options, 'ask') as PermissionMode;
}

function syncPluginEnginePermission(
  pluginEngine: PluginEngineSelection | null,
  permissionMode: PermissionMode | null,
): PluginEngineSelection | null {
  if (!pluginEngine) return null;
  return {
    providerId: pluginEngine.providerId,
    ...(pluginEngine.deviceId ? { deviceId: pluginEngine.deviceId } : {}),
    modelId: pluginEngine.modelId,
    ...(permissionMode && isPluginEnginePermissionModeId(permissionMode) ? { permissionMode } : {}),
    ...(pluginEngine.effort ? { effort: pluginEngine.effort } : {}),
    ...(pluginEngine.fastMode ? { fastMode: pluginEngine.fastMode } : {}),
  };
}

export function getDraftPermissionPreference(
  draft: Pick<NewMakerDraft, 'permissionMode' | 'newChatDefaultPermissionMode'>,
): PermissionMode {
  return draft.newChatDefaultPermissionMode ?? draft.permissionMode ?? 'auto';
}

export function getNewBotDefaultPermissionPreference(
  draft: Pick<NewMakerDraft, 'newBotDefaultPermissionMode'> = currentDraft,
): 'auto' | 'bypassPermissions' {
  return draft.newBotDefaultPermissionMode === 'bypassPermissions' ? 'bypassPermissions' : 'auto';
}

const MAX_PROJECT_WORKTREE_PREFS = 200;

export function normalizeWorktreeProjectKey(repoOrCwd: string | null | undefined): string | null {
  if (typeof repoOrCwd !== 'string') return null;
  const trimmed = repoOrCwd.trim();
  if (!trimmed) return null;
  const normalizedSlashes = trimmed.replace(/\\/g, '/');
  const stripped = normalizedSlashes.replace(/\/+$/, '');
  const canonical = stripped || normalizedSlashes;
  return /^[A-Za-z]:/.test(canonical) ? canonical.toLowerCase() : canonical;
}

function sanitizeWorktreeEnabledByProject(raw: unknown): Record<string, boolean> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = Object.entries(raw as Record<string, unknown>);
  const out: Record<string, boolean> = {};
  let count = 0;
  for (const [k, v] of entries) {
    if (typeof v !== 'boolean') continue;
    const key = normalizeWorktreeProjectKey(k);
    if (!key) continue;
    out[key] = v;
    count += 1;
    if (count >= MAX_PROJECT_WORKTREE_PREFS) break;
  }
  return out;
}

export function resolveProjectWorktreeEnabled(
  draft: Pick<NewMakerDraft, 'worktreeEnabled' | 'worktreeEnabledByProject'>,
  repoOrCwd: string | null | undefined,
): boolean {
  const key = normalizeWorktreeProjectKey(repoOrCwd);
  if (key && draft.worktreeEnabledByProject && key in draft.worktreeEnabledByProject) {
    return draft.worktreeEnabledByProject[key] === true;
  }
  return draft.worktreeEnabled === true;
}

type DraftWorktreePreferences = Pick<
  NewMakerDraft,
  'worktreeEnabled' | 'worktreeEnabledByProject' | 'worktreeMode' | 'worktreeOnDemandByProject' | 'worktreePreferenceCustomized'
>;

export function resolveDraftWorktreeTarget(
  draft: DraftWorktreePreferences,
  workingDir: string | null | undefined,
  baseRepo: string | null,
  deviceId?: string | null,
): { projectKey: string | null; mode: WorktreeMode | undefined } {
  const projectKey = deviceId
    ? remoteWorktreeProjectKey(deviceId, workingDir)
    : normalizeWorktreeProjectKey(workingDir);
  if (projectKey && Object.hasOwn(draft.worktreeEnabledByProject ?? {}, projectKey)) {
    return { projectKey, mode: resolveProjectWorktreeMode(draft, projectKey) };
  }
  if (baseRepo && !workingDirEquals(workingDir, baseRepo, { windows: true })) {
    return { projectKey, mode: 'main' };
  }
  return { projectKey, mode: deviceId ? undefined : resolveProjectWorktreeMode(draft, projectKey) };
}

export function resolveProjectWorktreeMode(draft: DraftWorktreePreferences, repoOrCwd?: string | null): WorktreeMode {
  const key = normalizeWorktreeProjectKey(repoOrCwd);
  if (key && draft.worktreeEnabledByProject && Object.hasOwn(draft.worktreeEnabledByProject, key)) {
    return worktreeModeForPreference(draft.worktreeEnabledByProject[key], draft.worktreeOnDemandByProject?.[key] ? 'on-demand' : undefined);
  }
  if (!draft.worktreePreferenceCustomized) return 'on-demand';
  return worktreeModeForPreference(draft.worktreeEnabled, draft.worktreeMode);
}

function sameProjectWorktreePrefs(
  a: Record<string, boolean> | undefined,
  b: Record<string, boolean> | undefined,
): boolean {
  const aEntries = Object.entries(a ?? {});
  const bMap = b ?? {};
  if (aEntries.length !== Object.keys(bMap).length) return false;
  return aEntries.every(([k, v]) => bMap[k] === v);
}

function makeDefault(): NewMakerDraft {
  return {
    vendor: 'cc',
    workingDir: null,
    explicitNoProject: false,
    remoteHostId: null,
    deviceLinkDeviceId: null,
    deviceLinkDeviceName: null,
    agentDeviceId: null,
    agentDeviceName: null,
    collab: defaultCollab(),
    worktreeEnabled: DEFAULT_WORKTREE_ENABLED,
    worktreePreferenceCustomized: false,
    worktreeEnabledByProject: {},
    worktreeOnDemandByProject: {},
    fastModeByModel: {},
    effortByModel: {},
    extraDirs: [],
    writableDirs: [],
    lastByVendor: {
      cc: defaultVendorPrefs('cc'),
      pi: defaultVendorPrefs('pi'),
      orca: defaultVendorPrefs('orca'),
      codex: defaultVendorPrefs('codex'),
    },
    modelChosenByVendor: {},
    defaultTupleCustomized: false,
    newChatDefaultPermissionMode: null,
    newBotDefaultPermissionMode: null,
    permissionMode: null,
    defaultTupleSelectionCustomized: false,
    pluginModel: null,
    modelGroup: null,
    sourcePinned: false,
    remoteTargetSourcePinned: false,
    pluginEngine: null,
    pluginEngineSourcePinned: false,
  };
}

function normalizeDraftWorkingDir(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = normalizeWorkingDirForStorage(raw);
  if (normalized == null) return null;
  return getManagedWorktreeBasePath(normalized) ?? normalized;
}

function sanitize(raw: unknown): NewMakerDraft {
  const def = makeDefault();
  if (!raw || typeof raw !== 'object') return def;
  const r = raw as Partial<NewMakerDraft>;
  const vendor: MakerVendor = isSelectableVendor(r.vendor) ? r.vendor : def.vendor;
  const workingDir = r.deviceLinkDeviceId ? null : normalizeDraftWorkingDir(r.workingDir);
  const remoteHostId =
    typeof r.remoteHostId === 'string' && r.remoteHostId.trim().length > 0
      ? r.remoteHostId.trim()
      : null;
  const lastByVendorRaw = (r.lastByVendor ?? {}) as Partial<NewMakerDraft['lastByVendor']>;
  const choice = r.remoteModelChoice;
  const remoteModelChoice = choice &&
    typeof choice.deviceId === 'string' && choice.deviceId.length > 0 &&
    choice.vendor === vendor &&
    typeof choice.model === 'string' && choice.model.length > 0 &&
    typeof choice.providerId === 'string' && choice.providerId.length > 0 &&
    typeof choice.effort === 'string' &&
    (typeof choice.fastMode === 'boolean' || choice.fastMode === 'ultrafast')
    ? {
        ...choice,
        sourcePinned: typeof choice.sourcePinned === 'boolean' ? choice.sourcePinned : r.sourcePinned === true,
      }
    : undefined;
  const fastModeByModelRaw =
    r.fastModeByModel && typeof r.fastModeByModel === 'object'
      ? (r.fastModeByModel as Record<string, unknown>)
      : {};
  const fastModeByModel = Object.fromEntries(
    Object.entries(fastModeByModelRaw)
      .filter(([modelId]) => modelId.length > 0)
      .map(([modelId, enabled]) => [modelId, enabled === 'ultrafast' ? 'ultrafast' as const : enabled === true]),
  );
  const effortByModelRaw =
    r.effortByModel && typeof r.effortByModel === 'object'
      ? (r.effortByModel as Record<string, unknown>)
      : {};
  const effortByModel = Object.fromEntries(
    Object.entries(effortByModelRaw)
      .filter(
        ([modelId, effort]) =>
          modelId.length > 0 && typeof effort === 'string' && effort.length > 0,
      )
      .map(([modelId, effort]) => [modelId, effort as Effort]),
  );
  const extraDirs: string[] = [];
  const writableDirs: string[] = [];
  const collabRaw = (r as { collab?: Partial<CollabDraft> }).collab;
  const collabWorker: CollabDraft['worker'] =
    collabRaw?.worker === 'cc' || collabRaw?.worker === 'pi' || collabRaw?.worker === 'acp'
      ? collabRaw.worker : 'codex';
  const collabEnabled = collabRaw?.enabled === true && collabRaw.team === undefined;
  const workerConfig: CollabWorkerConfig | undefined = (() => {
    const wc = collabRaw?.workerConfig;
    if (!wc || typeof wc !== 'object') return undefined;
    if (typeof wc.agentDeviceId === 'string' || (collabWorker === 'acp' && typeof wc.executionDeviceId === 'string' && wc.executionDeviceId)) {
      return undefined;
    }
    const modelGroup = sanitizeModelGroupSelection({ type: 'route', id: wc.modelGroup })?.id;
    if (modelGroup && (r.deviceLinkDeviceId || wc.executionDeviceId)) return undefined;
    const model = typeof wc.model === 'string' && wc.model.trim() ? wc.model : undefined;
    if (!model) return undefined;
    const role = typeof wc.role === 'string' && wc.role.trim() ? wc.role.trim() : 'developer';
    return {
      role,
      model,
      ...(modelGroup ? { modelGroup } : {}),
      ...(modelGroup && (wc.routeTaskEffort === null || typeof wc.routeTaskEffort === 'string')
        ? { routeTaskEffort: wc.routeTaskEffort } : {}),
      effort: typeof wc.effort === 'string' ? (wc.effort as Effort) : undefined,
      fast: (typeof wc.fast === 'boolean' || wc.fast === 'ultrafast') ? wc.fast : undefined,
      providerId:
        typeof wc.providerId === 'string' && wc.providerId.trim()
          ? wc.providerId.trim()
          : undefined,
      ...(wc.agentDeviceId === null || collabWorker === 'acp' ? { agentDeviceId: null } : {}),
      ...(wc.followsWorkerPermissionDefault === true
        ? { followsWorkerPermissionDefault: true as const }
        : { workerPermissionMode: wc.workerPermissionMode === 'bypassPermissions' ? 'bypassPermissions' as const : 'auto' as const }),
    };
  })();
  const collab: CollabDraft = collabWorker === 'acp' && (remoteHostId || r.deviceLinkDeviceId || !workerConfig?.providerId)
    ? defaultCollab()
    : { enabled: collabEnabled, worker: collabWorker, workerConfig };
  const newChatDefaultPermissionMode =
    r.newChatDefaultPermissionMode === 'auto' || r.newChatDefaultPermissionMode === 'bypassPermissions'
      ? r.newChatDefaultPermissionMode : null;
  const newBotDefaultPermissionMode =
    r.newBotDefaultPermissionMode === 'auto' || r.newBotDefaultPermissionMode === 'bypassPermissions'
      ? r.newBotDefaultPermissionMode : null;
  const sanitizeVendorPrefs = (p: Partial<VendorPrefs> | undefined, v: MakerVendor): VendorPrefs => {
    const fallback = { ...defaultVendorPrefs(v), permissionMode: newChatDefaultPermissionMode ?? 'auto' };
    const permissionModeCustomized = p?.permissionModeCustomized === true ||
      (p?.permissionModeCustomized === undefined && typeof p?.permissionMode === 'string' &&
        p.permissionMode !== 'auto' && p.permissionMode !== 'plan');
    if (!p || typeof p !== 'object') return fallback;
    const legacyPlanPermission = p.permissionMode === 'plan';
    return {
      model: typeof p.model === 'string' && p.model.length > 0 ? p.model : fallback.model,
      ...(p.modelSelectionPending === true ? { modelSelectionPending: true as const } : {}),
      effort: typeof p.effort === 'string' ? (p.effort as Effort) : fallback.effort,
      permissionMode:
        permissionModeCustomized && typeof p.permissionMode === 'string' && !legacyPlanPermission
          ? (p.permissionMode as PermissionMode)
          : fallback.permissionMode,
      permissionModeCustomized,
      planMode: p.planMode === true || legacyPlanPermission,
      providerId:
        typeof p.providerId === 'string' && p.providerId.length > 0 ? p.providerId : null,
    };
  };
  const modelChosenRaw =
    r.modelChosenByVendor && typeof r.modelChosenByVendor === 'object'
      ? (r.modelChosenByVendor as Record<string, unknown>)
      : {};
  const modelChosenByVendor: Partial<Record<MakerVendor, boolean>> = {};
  for (const v of ['cc', 'orca', 'codex', 'pi'] as const) {
    if (modelChosenRaw[v] === true) modelChosenByVendor[v] = true;
  }
  const legacyCcPrefs = lastByVendorRaw.cc;
  const legacyCcSeedModels = new Set([def.lastByVendor.cc.model, 'claude-sonnet-4-6']);
  const isKnownProductTuple = (slotVendor: MakerVendor, prefs: Partial<VendorPrefs>): boolean =>
    typeof prefs.providerId === 'string' &&
    prefs.providerId.length > 0 &&
    typeof prefs.model === 'string' &&
    prefs.model.length > 0 &&
    isKnownProductDefaultTupleIdentity({
      vendor: slotVendor,
      providerId: prefs.providerId,
      model: prefs.model,
    });
  const legacyCcModelCandidate =
    vendor === 'cc' &&
    legacyCcPrefs &&
    typeof legacyCcPrefs === 'object' &&
    typeof legacyCcPrefs.model === 'string' &&
    legacyCcPrefs.model.length > 0 &&
    !legacyCcSeedModels.has(legacyCcPrefs.model);
  const legacyCcModel =
    legacyCcModelCandidate &&
    (r.defaultTupleCustomized === undefined || !isKnownProductTuple('cc', legacyCcPrefs));
  const legacySourceSelection = (['cc', 'orca', 'codex', 'pi'] as const).some((slotVendor) => {
    const prefs = lastByVendorRaw[slotVendor];
    if (
      !prefs ||
      typeof prefs !== 'object' ||
      typeof prefs.providerId !== 'string' ||
      prefs.providerId.length === 0
    ) {
      return false;
    }
    return r.defaultTupleCustomized === undefined || !isKnownProductTuple(slotVendor, prefs);
  });
  const legacySelectionCustomized =
    Object.values(modelChosenByVendor).some(Boolean) || legacyCcModel || legacySourceSelection;
  const legacyTuningCustomized =
    Object.keys(effortByModel).length > 0 || Object.keys(fastModeByModel).length > 0;
  const defaultTupleSelectionCustomized =
    r.defaultTupleSelectionCustomized === true ||
    (r.defaultTupleSelectionCustomized === undefined &&
      r.defaultTupleCustomized !== false &&
      legacySelectionCustomized);
  const defaultTupleCustomized =
    r.defaultTupleCustomized === true ||
    defaultTupleSelectionCustomized ||
    (r.defaultTupleCustomized === undefined && legacyTuningCustomized);
  const worktreePreferenceCustomized =
    (r.worktreePreferenceCustomized === true || r.worktreePreferenceCustomized === undefined)
    && typeof r.worktreeEnabled === 'boolean';
  const worktreeEnabled = worktreePreferenceCustomized
    ? r.worktreeEnabled === true
    : DEFAULT_WORKTREE_ENABLED;
  const worktreeEnabledByProject = sanitizeWorktreeEnabledByProject(r.worktreeEnabledByProject);
  const sanitizedLastByVendor: Record<MakerVendor, VendorPrefs> = {
    cc: sanitizeVendorPrefs(lastByVendorRaw.cc, 'cc'),
    pi: sanitizeVendorPrefs(lastByVendorRaw.pi, 'pi'),
    orca: sanitizeVendorPrefs(lastByVendorRaw.orca, 'orca'),
    codex: sanitizeVendorPrefs(lastByVendorRaw.codex, 'codex'),
  };
  const sanitizedPluginEngine = sanitizePluginEngine(r.pluginEngine);
  const permissionMode: PermissionMode | null =
    r.permissionMode === null
      ? null
      : isSharedPermissionMode(r.permissionMode)
        ? (r.permissionMode as PermissionMode)
        : sanitizedPluginEngine?.permissionMode
          ? (sanitizedPluginEngine.permissionMode as PermissionMode)
          : sanitizedLastByVendor[vendor].permissionModeCustomized
            ? sanitizedLastByVendor[vendor].permissionMode
            : null;
  if (permissionMode != null) {
    for (const v of ALL_BUILTIN_VENDORS) {
      sanitizedLastByVendor[v] = {
        ...sanitizedLastByVendor[v],
        permissionMode: resolveBuiltinVendorPermissionMode(v, permissionMode),
        permissionModeCustomized: true,
      };
    }
  }
  const syncedPluginEngine =
    permissionMode != null
      ? syncPluginEnginePermission(sanitizedPluginEngine, permissionMode)
      : sanitizedPluginEngine;
  const localBuiltinVendor = isSelectableVendor(r.localBuiltinVendor)
    ? r.localBuiltinVendor
    : undefined;
  const worktreeMode = worktreePreferenceCustomized
    ? worktreeModeForPreference(worktreeEnabled, r.worktreeMode)
    : undefined;
  return {
    vendor,
    ...(localBuiltinVendor ? { localBuiltinVendor } : {}),
    workingDir,
    explicitNoProject: workingDir == null && r.explicitNoProject === true,
    remoteHostId: workingDir == null ? null : remoteHostId,
    deviceLinkDeviceId: null,
    deviceLinkDeviceName: null,
    agentDeviceId: remoteHostId ? null : remoteModelChoice?.deviceId ?? null,
    agentDeviceName: remoteHostId ? null : remoteModelChoice?.deviceName ?? null,
    remoteModelChoice,
    collab,
    worktreeEnabled,
    worktreePreferenceCustomized,
    worktreeEnabledByProject,
    ...(worktreeMode !== undefined ? { worktreeMode } : {}),
    worktreeOnDemandByProject: sanitizeWorktreeEnabledByProject(r.worktreeOnDemandByProject),
    fastModeByModel,
    effortByModel,
    extraDirs,
    writableDirs,
    lastByVendor: sanitizedLastByVendor,
    modelChosenByVendor,
    defaultTupleCustomized,
    newChatDefaultPermissionMode,
    newBotDefaultPermissionMode,
    permissionMode,
    defaultTupleSelectionCustomized,
    pluginModel: sanitizePluginModel(r.pluginModel),
    modelGroup: sanitizeModelGroupSelection(r.modelGroup),
    sourcePinned: r.sourcePinned === true,
    remoteTargetSourcePinned: false,
    pluginEngine: syncedPluginEngine,
    pluginEngineSourcePinned: syncedPluginEngine
      ? (typeof r.pluginEngineSourcePinned === 'boolean' ? r.pluginEngineSourcePinned : r.sourcePinned === true)
      : false,
  };
}

function sanitizePluginEngine(value: unknown): NewMakerDraft['pluginEngine'] {
  if (!value || typeof value !== 'object') return null;
  const { providerId, modelId, permissionMode, effort, fastMode, deviceId } = value as {
    providerId?: unknown; modelId?: unknown; permissionMode?: unknown; effort?: unknown; fastMode?: unknown; deviceId?: unknown;
  };
  if (deviceId !== undefined && (
    typeof deviceId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(deviceId)
    || (isProviderShareAgentDeviceId(deviceId) && !/^share:[A-Za-z0-9]/.test(deviceId))
  )) return null;
  if (
    typeof providerId !== 'string' || providerId.length > 512 || !pluginEngineKeyFromProviderId(providerId)
    || typeof modelId !== 'string' || !modelId.trim() || modelId.length > 256
  ) return null;
  return {
    providerId,
    ...(typeof deviceId === 'string' ? { deviceId } : {}),
    modelId,
    ...(isPluginEnginePermissionModeId(permissionMode) ? { permissionMode } : {}),
    ...(isPluginEngineEffort(effort) ? { effort } : {}),
    ...(fastMode === true || fastMode === 'ultrafast' ? { fastMode } : {}),
  };
}

function sanitizePluginModel(value: unknown): NewMakerDraft['pluginModel'] {
  if (!value || typeof value !== 'object') return null;
  const { pluginId, modelId } = value as { pluginId?: unknown; modelId?: unknown };
  return typeof pluginId === 'string' && pluginId.trim() && pluginId.length <= 512
    && typeof modelId === 'string' && modelId.trim() && modelId.length <= 64
    ? { pluginId, modelId }
    : null;
}

type StoredDraftRecord = Record<string, unknown>;

function readStoredTeamCollab(): CollabDraft | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    const raw = window.localStorage.getItem(ownerStorageKey(TEAM_STORAGE_KEY));
    if (raw === null) return undefined;
    const record = JSON.parse(raw) as { team?: unknown; enabled?: unknown; modelOverrideIds?: unknown } | null;
    const team = readNewTaskTeamDraft(record?.team);
    if (!team) return undefined;
    if (Array.isArray(record?.modelOverrideIds)) {
      const overrides = new Set(record.modelOverrideIds);
      for (const { id, values } of team.draft.members) {
        if (overrides.has(id)) values.modelSettingsEdited = true;
      }
    }
    return { enabled: record?.enabled === true, worker: 'codex', team };
  } catch {
    return undefined;
  }
}

function withStoredTeam(draft: NewMakerDraft): NewMakerDraft {
  const collab = readStoredTeamCollab();
  return collab ? { ...draft, collab } : draft;
}

function loadFromStorage(): NewMakerDraft {
  const stored = readStoredDraftRecord();
  return withStoredTeam(stored ? sanitize(stored) : makeDefault());
}

function writeLegacyDraft(record: StoredDraftRecord | NewMakerDraft) {
  const collab = record.collab as Partial<CollabDraft> | undefined;
  const legacy = collab?.team || readStoredTeamCollab() ? { ...record, collab: defaultCollab() } : record;
  window.localStorage.setItem(storageKey(), JSON.stringify(legacy));
}

const unpersistedProviderDeletions = new Map<MakerVendor, {
  ownerStamp: DataOwnerPushStamp;
  providerId: string;
}>();

function parseStoredDraftRecord(raw: string | null): StoredDraftRecord | undefined {
  if (raw == null) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    let record = parsed as StoredDraftRecord;
    for (const [vendor, deletion] of unpersistedProviderDeletions) {
      if (activeDataOwnerId !== deletion.ownerStamp.dataOwnerId
        || !isDataOwnerPushStampCurrent(deletion.ownerStamp)) {
        unpersistedProviderDeletions.delete(vendor);
        continue;
      }
      const draft = sanitize(record);
      const prefs = draft.lastByVendor[vendor];
      if (prefs.providerId !== deletion.providerId || prefs.modelSelectionPending) {
        unpersistedProviderDeletions.delete(vendor);
        continue;
      }
      record = { ...record, defaultTupleCustomized: true, defaultTupleSelectionCustomized: true,
        lastByVendor: { ...draft.lastByVendor, [vendor]: { ...prefs, modelSelectionPending: true } } };
    }
    return record;
  } catch {
    return undefined;
  }
}

interface StoredWorktreePreference {
  worktreeEnabled: boolean;
  worktreePreferenceCustomized: boolean;
  worktreeMode?: WorktreeMode;
  worktreeOnDemandByProject?: Record<string, boolean>;
  worktreeEnabledByProject: Record<string, boolean>;
}

type StoredDefaultTuplePreference = Pick<
  NewMakerDraft,
  | 'vendor'
  | 'localBuiltinVendor'
  | 'fastModeByModel'
  | 'effortByModel'
  | 'lastByVendor'
  | 'remoteModelChoice'
  | 'pluginEngine'
  | 'pluginEngineSourcePinned'
  | 'pluginModel'
  | 'modelGroup'
  | 'sourcePinned'
  | 'modelChosenByVendor'
  | 'newChatDefaultPermissionMode'
  | 'newBotDefaultPermissionMode'
  | 'permissionMode'
  | 'defaultTupleCustomized'
  | 'defaultTupleSelectionCustomized'
>;

function normalizeLocalBuiltinVendor(vendor: MakerVendor): SelectableVendor {
  return vendor === 'orca' ? 'cc' : vendor;
}

function defaultTuplePreferenceOf(draft: NewMakerDraft): StoredDefaultTuplePreference {
  return {
    vendor: draft.vendor,
    ...(draft.localBuiltinVendor ? { localBuiltinVendor: draft.localBuiltinVendor } : {}),
    fastModeByModel: draft.fastModeByModel,
    effortByModel: draft.effortByModel,
    lastByVendor: draft.lastByVendor,
    remoteModelChoice: draft.remoteModelChoice,
    pluginEngine: draft.pluginEngine,
    pluginEngineSourcePinned: Boolean(draft.pluginEngine && draft.pluginEngineSourcePinned === true),
    pluginModel: draft.pluginModel,
    modelGroup: draft.modelGroup,
    sourcePinned: draft.sourcePinned,
    modelChosenByVendor: draft.modelChosenByVendor,
    newChatDefaultPermissionMode: draft.newChatDefaultPermissionMode ?? null,
    newBotDefaultPermissionMode: draft.newBotDefaultPermissionMode ?? null,
    permissionMode: draft.permissionMode ?? null,
    defaultTupleCustomized: draft.defaultTupleCustomized,
    defaultTupleSelectionCustomized: draft.defaultTupleSelectionCustomized,
  };
}

function mergeStoredWorktreePreference(
  draft: NewMakerDraft,
  pref: StoredWorktreePreference,
): NewMakerDraft {
  const next: NewMakerDraft = {
    ...draft,
    worktreeEnabled: pref.worktreeEnabled,
    worktreePreferenceCustomized: pref.worktreePreferenceCustomized,
    worktreeEnabledByProject: pref.worktreeEnabledByProject,
    worktreeOnDemandByProject: pref.worktreeOnDemandByProject ?? {},
  };
  if (pref.worktreeMode !== undefined) {
    next.worktreeMode = pref.worktreeMode;
  } else {
    delete next.worktreeMode;
  }
  return next;
}

function extractStoredWorktreePreference(
  parsed: StoredDraftRecord | undefined,
  sanitized?: NewMakerDraft,
): StoredWorktreePreference | undefined {
  if (
    !parsed
    || (
      !('worktreeEnabled' in parsed)
      && !('worktreePreferenceCustomized' in parsed)
      && !('worktreeEnabledByProject' in parsed)
    )
  ) {
    return undefined;
  }
  const resolved = sanitized ?? sanitize(parsed);
  return {
    worktreeEnabled: resolved.worktreeEnabled,
    worktreePreferenceCustomized: resolved.worktreePreferenceCustomized,
    worktreeEnabledByProject: resolved.worktreeEnabledByProject ?? {},
    ...(resolved.worktreeMode !== undefined ? { worktreeMode: resolved.worktreeMode } : {}),
    worktreeOnDemandByProject: resolved.worktreeOnDemandByProject ?? {},
  };
}

function parseStoredWorktreePreference(
  raw: string | null,
): StoredWorktreePreference | undefined {
  return extractStoredWorktreePreference(parseStoredDraftRecord(raw));
}

function applyStoredWorktreePreference(
  storedWorktreePreference: StoredWorktreePreference | undefined,
): boolean {
  if (
    storedWorktreePreference === undefined
    || (
      storedWorktreePreference.worktreeMode === currentDraft.worktreeMode
      && sameProjectWorktreePrefs(storedWorktreePreference.worktreeOnDemandByProject, currentDraft.worktreeOnDemandByProject)
      && storedWorktreePreference.worktreeEnabled === currentDraft.worktreeEnabled
      && storedWorktreePreference.worktreePreferenceCustomized
        === currentDraft.worktreePreferenceCustomized
      && sameProjectWorktreePrefs(
        storedWorktreePreference.worktreeEnabledByProject,
        currentDraft.worktreeEnabledByProject,
      )
    )
  ) {
    return false;
  }
  currentDraft = mergeStoredWorktreePreference(currentDraft, storedWorktreePreference);
  return true;
}

function parseStoredDefaultTuplePreference(
  raw: string | null,
): StoredDefaultTuplePreference | undefined {
  const parsed = parseStoredDraftRecord(raw);
  if (!parsed) return undefined;
  return defaultTuplePreferenceOf(sanitize(parsed));
}

function readStoredDraftRecord(): StoredDraftRecord | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return parseStoredDraftRecord(window.localStorage.getItem(storageKey()));
  } catch {
    return undefined;
  }
}

function readStoredWorktreePreference(): StoredWorktreePreference | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return parseStoredWorktreePreference(window.localStorage.getItem(storageKey()));
  } catch {
    return undefined;
  }
}

function readStoredDefaultTuplePreference(): StoredDefaultTuplePreference | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return parseStoredDefaultTuplePreference(window.localStorage.getItem(storageKey()));
  } catch {
    return undefined;
  }
}

function hasSameDefaultTuplePreference(
  left: StoredDefaultTuplePreference,
  right: StoredDefaultTuplePreference,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

type PreferenceSyncFallback = 'full-draft' | 'worktree-only' | null;
let preferenceSyncFallback: PreferenceSyncFallback = null;

function mergeStoredTuple(stored: StoredDefaultTuplePreference): NewMakerDraft {
  const following = persistedDraftVendor(activeDataOwnerId, currentDraft.vendor) !== currentDraft.vendor;
  const pluginEngine =
    stored.pluginEngine && stored.permissionMode != null
      ? syncPluginEnginePermission(stored.pluginEngine, stored.permissionMode)
      : stored.pluginEngine;
  const next = {
    ...currentDraft,
    ...stored,
    vendor: following ? currentDraft.vendor : stored.vendor,
    pluginEngine,
  };
  if (!next.deviceLinkDeviceId && !next.remoteHostId && (currentDraft.remoteModelChoice || stored.remoteModelChoice)) {
    next.agentDeviceId = stored.remoteModelChoice?.deviceId ?? null;
    next.agentDeviceName = stored.remoteModelChoice?.deviceName ?? null;
  }
  return next;
}

function rebaseStoredDefaultTuplePreference(): void {
  const stored = readStoredDefaultTuplePreference();
  if (
    stored !== undefined &&
    !hasSameDefaultTuplePreference(stored, defaultTuplePreferenceOf(currentDraft))
  ) {
    currentDraft = mergeStoredTuple(stored);
    emit();
  }
}

export function rebaseDraftFromStorage(): NewMakerDraft {
  const worktreeChanged = applyStoredWorktreePreference(readStoredWorktreePreference());
  const stored = readStoredDefaultTuplePreference();
  const tupleChanged =
    stored !== undefined &&
    !hasSameDefaultTuplePreference(stored, defaultTuplePreferenceOf(currentDraft));
  if (tupleChanged && stored) {
    currentDraft = mergeStoredTuple(stored);
  }
  if (worktreeChanged || tupleChanged) {
    emit();
  }
  return currentDraft;
}

function scheduleWrite(
  options: {
    preserveStoredWorktreePreference?: boolean;
    preserveStoredDefaultTuplePreference?: boolean;
    persistTeam?: boolean;
  } = {},
): void {
  if (typeof window === 'undefined') return;
  const storedWorktreePreference = options.preserveStoredWorktreePreference !== false
    ? readStoredWorktreePreference()
    : undefined;
  applyStoredWorktreePreference(storedWorktreePreference);
  const storedDefaultTuplePreference =
    options.preserveStoredDefaultTuplePreference !== false
      ? readStoredDefaultTuplePreference()
      : undefined;
  if (
    storedDefaultTuplePreference !== undefined &&
    !hasSameDefaultTuplePreference(
      storedDefaultTuplePreference,
      defaultTuplePreferenceOf(currentDraft),
    )
  ) {
    currentDraft = mergeStoredTuple(storedDefaultTuplePreference);
  }
  try {
    const { remoteTargetSourcePinned: _windowLocalPinned, ...persistedDraft } = currentDraft;
    const { enabled, team } = currentDraft.collab;
    const teamKey = ownerStorageKey(TEAM_STORAGE_KEY);
    if (options.persistTeam && !team) window.localStorage.removeItem(teamKey);
    writeLegacyDraft({ ...persistedDraft, vendor: persistedDraftVendor(activeDataOwnerId, currentDraft.vendor) });
    if (options.persistTeam && team) {
      const members = team.draft.members.map(({ values: { modelSettingsEdited: _edited, pendingModelMemoryEdits: _pending, ...values }, ...member }) => ({
        ...member, values,
      }));
      const modelOverrideIds = team.draft.members.filter(member => member.values.modelSettingsEdited).map(member => member.id);
      window.localStorage.setItem(teamKey, JSON.stringify({
        enabled, modelOverrideIds: modelOverrideIds.length ? modelOverrideIds : undefined,
        team: { ...team, draft: { ...team.draft, members } },
      }));
    }
    preferenceSyncFallback = null;
  } catch {
    preferenceSyncFallback = 'full-draft';
  }
}

let currentDraft: NewMakerDraft = loadFromStorage();
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

const removeStorageListener = (() => {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return null;
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea && event.storageArea !== window.localStorage) return;
    if (event.key === ownerStorageKey(TEAM_STORAGE_KEY)) {
      const team = readStoredTeamCollab();
      if (team || currentDraft.collab.team) {
        currentDraft = { ...currentDraft, collab: team ?? sanitize(readStoredDraftRecord() ?? {}).collab };
        runAsStorageEventSync(emit);
      }
      return;
    }
    if (event.key !== storageKey()) return;
    const liveWorktreePreference = readStoredWorktreePreference();
    const nextWorktreePreference =
      liveWorktreePreference ??
      (
        event.newValue == null
          ? {
              worktreeEnabled: DEFAULT_WORKTREE_ENABLED,
              worktreePreferenceCustomized: false,
              worktreeMode: undefined,
              worktreeOnDemandByProject: {},
              worktreeEnabledByProject: {},
            }
          : parseStoredWorktreePreference(event.newValue)
      );
    const liveDefaultTuplePreference = readStoredDefaultTuplePreference();
    const nextDefaultTuplePreference =
      liveDefaultTuplePreference ??
      (
        event.newValue == null
          ? defaultTuplePreferenceOf(makeDefault())
          : parseStoredDefaultTuplePreference(event.newValue)
      );
    const worktreeChanged =
      nextWorktreePreference !== undefined
      && (
        nextWorktreePreference.worktreeMode !== currentDraft.worktreeMode
        || !sameProjectWorktreePrefs(nextWorktreePreference.worktreeOnDemandByProject, currentDraft.worktreeOnDemandByProject)
        || nextWorktreePreference.worktreeEnabled !== currentDraft.worktreeEnabled
        || nextWorktreePreference.worktreePreferenceCustomized
          !== currentDraft.worktreePreferenceCustomized
        || !sameProjectWorktreePrefs(
          nextWorktreePreference.worktreeEnabledByProject,
          currentDraft.worktreeEnabledByProject,
        )
      );
    const defaultTupleChanged =
      nextDefaultTuplePreference !== undefined
      && !hasSameDefaultTuplePreference(
        nextDefaultTuplePreference,
        defaultTuplePreferenceOf(currentDraft),
      );
    if (!worktreeChanged && !defaultTupleChanged) return;
    const baseDraft: NewMakerDraft = {
      ...currentDraft,
      ...(defaultTupleChanged && nextDefaultTuplePreference ? mergeStoredTuple(nextDefaultTuplePreference) : {}),
    };
    currentDraft = worktreeChanged && nextWorktreePreference
      ? mergeStoredWorktreePreference(baseDraft, nextWorktreePreference)
      : baseDraft;
    runAsStorageEventSync(emit);
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
})();

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    removeStorageListener?.();
  });
}

export function getDraft(): NewMakerDraft {
  return currentDraft;
}

export function getDraftForPreferenceSync(): NewMakerDraft {
  const stored = readStoredDraftRecord();
  if (!stored || preferenceSyncFallback === 'full-draft') return { ...currentDraft, vendor: persistedDraftVendor(activeDataOwnerId, currentDraft.vendor) };
  const persistedDraft = withStoredTeam(sanitize(stored));
  if (preferenceSyncFallback !== 'worktree-only') return persistedDraft;
  const synced: NewMakerDraft = {
    ...persistedDraft,
    worktreeEnabled: currentDraft.worktreeEnabled,
    worktreePreferenceCustomized: currentDraft.worktreePreferenceCustomized,
  };
  if (currentDraft.worktreeMode !== undefined) synced.worktreeMode = currentDraft.worktreeMode;
  else delete synced.worktreeMode;
  return synced;
}

export function getDraftForOwnerPreferenceSync(ownerId: string | null): NewMakerDraft | null {
  return activeDataOwnerId === ownerId ? getDraftForPreferenceSync() : null;
}

export function setNewMakerDraftOwner(ownerId: string | null): void {
  const normalized = typeof ownerId === 'string' && ownerId.trim().length > 0 ? ownerId : null;
  if (activeDataOwnerId === normalized) return;
  resetRemoteDraftEngineFollow();
  pendingLocalPluginEngineNavigation = false;
  skipNextDraftMoveOnStorageKeyChange = false;
  activeDataOwnerId = normalized;
  unpersistedProviderDeletions.clear();
  currentDraft = loadFromStorage();
  preferenceSyncFallback = null;
  emit();
}

export function applyHostNewMakerDefaultsSnapshot(ownerId: string | null, raw: unknown): void {
  const normalized = typeof ownerId === 'string' && ownerId.trim().length > 0 ? ownerId : null;
  if (activeDataOwnerId !== normalized) return;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const snap = raw as Record<string, unknown>;
  const hasField = (key: string) => key in snap && snap[key] !== undefined;
  const base = currentDraft;
  const isRemoteDraftTarget = Boolean(base.remoteHostId || base.deviceLinkDeviceId);
  let permissionMode: PermissionMode | null = hasField('permissionMode') ? null : base.permissionMode;
  let newChatDefaultPermissionMode: 'auto' | 'bypassPermissions' | null =
    hasField('permissionMode') ? null : (base.newChatDefaultPermissionMode ?? null);
  if (typeof snap.permissionMode === 'string' && isSharedPermissionMode(snap.permissionMode) && snap.permissionMode !== 'plan') {
    permissionMode = snap.permissionMode as PermissionMode;
    newChatDefaultPermissionMode =
      base.newChatDefaultPermissionMode != null
      && (snap.permissionMode === 'auto' || snap.permissionMode === 'bypassPermissions')
        ? snap.permissionMode
        : null;
  }
  const fallbackVendorPermission: PermissionMode = newChatDefaultPermissionMode ?? permissionMode ?? 'auto';
  const nextLastByVendor: NewMakerDraft['lastByVendor'] = hasField('lastByVendor')
    ? {
        cc: { ...defaultVendorPrefs('cc'), permissionMode: fallbackVendorPermission },
        codex: { ...defaultVendorPrefs('codex'), permissionMode: fallbackVendorPermission },
        pi: { ...defaultVendorPrefs('pi'), permissionMode: fallbackVendorPermission },
        orca: { ...base.lastByVendor.orca },
      }
    : {
        cc: { ...base.lastByVendor.cc },
        codex: { ...base.lastByVendor.codex },
        pi: { ...base.lastByVendor.pi },
        orca: { ...base.lastByVendor.orca },
      };
  if (snap.lastByVendor && typeof snap.lastByVendor === 'object' && !Array.isArray(snap.lastByVendor)) {
    const rawLast = snap.lastByVendor as Record<string, unknown>;
    for (const vendor of ['cc', 'codex', 'pi'] as const) {
      const entry = rawLast[vendor];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      const fallback = nextLastByVendor[vendor];
      const perm = typeof rec.permissionMode === 'string' && isSharedPermissionMode(rec.permissionMode) && rec.permissionMode !== 'plan'
        ? (rec.permissionMode as PermissionMode)
        : fallback.permissionMode;
      nextLastByVendor[vendor] = {
        ...fallback,
        ...(typeof rec.model === 'string' && rec.model.length > 0 ? { model: rec.model } : {}),
        ...(typeof rec.effort === 'string' && rec.effort.length > 0 ? { effort: rec.effort as Effort } : {}),
        permissionMode: perm,
        permissionModeCustomized: perm !== 'auto',
        providerId: typeof rec.providerId === 'string' && rec.providerId.length > 0 ? rec.providerId : null,
      };
    }
  }
  const nextModelChosen: Partial<Record<MakerVendor, boolean>> = hasField('modelChosenByVendor')
    ? {}
    : { ...base.modelChosenByVendor };
  if (snap.modelChosenByVendor && typeof snap.modelChosenByVendor === 'object' && !Array.isArray(snap.modelChosenByVendor)) {
    const rawChosen = snap.modelChosenByVendor as Record<string, unknown>;
    for (const vendor of ['cc', 'codex', 'pi'] as const) {
      if (rawChosen[vendor] === true) nextModelChosen[vendor] = true;
    }
  }
  const fastModeByModel: Record<string, boolean | 'ultrafast'> = hasField('fastModeByModel')
    ? {}
    : { ...base.fastModeByModel };
  if (snap.fastModeByModel && typeof snap.fastModeByModel === 'object' && !Array.isArray(snap.fastModeByModel)) {
    for (const [k, v] of Object.entries(snap.fastModeByModel as Record<string, unknown>)) {
      if (k && (typeof v === 'boolean' || v === 'ultrafast')) fastModeByModel[k] = v;
    }
  }
  const effortByModel: Record<string, Effort> = hasField('effortByModel')
    ? {}
    : { ...base.effortByModel };
  if (snap.effortByModel && typeof snap.effortByModel === 'object' && !Array.isArray(snap.effortByModel)) {
    for (const [k, v] of Object.entries(snap.effortByModel as Record<string, unknown>)) {
      if (k && typeof v === 'string' && v.length > 0) effortByModel[k] = v as Effort;
    }
  }
  const modelGroup = hasField('selectedModelGroup')
    ? (sanitizeModelGroupSelection(snap.selectedModelGroup) ?? null)
    : base.modelGroup;
  const overlay = snap.selectedOverlay && typeof snap.selectedOverlay === 'object' && !Array.isArray(snap.selectedOverlay)
    ? (snap.selectedOverlay as Record<string, unknown>)
    : null;
  let pluginModel = hasField('selectedOverlay')
    ? (overlay && 'pluginModel' in overlay ? sanitizePluginModel(overlay.pluginModel) : null)
    : base.pluginModel;
  let pluginEngine = hasField('selectedPluginEngine')
    ? sanitizePluginEngine(snap.selectedPluginEngine)
    : base.pluginEngine;
  let vendor: MakerVendor = base.vendor;
  let localBuiltinVendor = base.localBuiltinVendor;
  let sourcePinned = base.sourcePinned;
  let pluginEngineSourcePinned = base.pluginEngineSourcePinned ?? false;
  let remoteModelChoice: NewMakerDraft['remoteModelChoice'] = hasField('selectedAppDefaultRoute')
    ? undefined
    : base.remoteModelChoice;
  let agentDeviceId: string | null = hasField('selectedAppDefaultRoute') && !isRemoteDraftTarget ? null : base.agentDeviceId;
  let agentDeviceName: string | null = hasField('selectedAppDefaultRoute') && !isRemoteDraftTarget ? null : base.agentDeviceName;
  let remoteTargetSourcePinned = hasField('selectedAppDefaultRoute') ? false : base.remoteTargetSourcePinned;
  const applyLocalBuiltInRoute = (route: Record<string, unknown>) => {
    const routeVendor: SelectableVendor | null =
      route.harness === 'claude' ? 'cc' : route.harness === 'codex' ? 'codex' : route.harness === 'pi' ? 'pi' : null;
    if (!routeVendor) return;
    vendor = routeVendor;
    localBuiltinVendor = routeVendor;
    sourcePinned = !modelGroup && nextModelChosen[routeVendor] === true;
    if (typeof route.model === 'string' && route.model.length > 0) {
      nextLastByVendor[routeVendor] = {
        ...nextLastByVendor[routeVendor],
        model: route.model,
        ...(typeof route.effort === 'string' && route.effort.length > 0 ? { effort: route.effort as Effort } : {}),
        ...(route.providerId === null || typeof route.providerId === 'string' ? { providerId: route.providerId } : {}),
      };
    }
  };
  if (snap.selectedRoute && typeof snap.selectedRoute === 'object' && !Array.isArray(snap.selectedRoute)) {
    applyLocalBuiltInRoute(snap.selectedRoute as Record<string, unknown>);
  }
  const effectiveRoute = snap.selectedAppDefaultRoute && typeof snap.selectedAppDefaultRoute === 'object' && !Array.isArray(snap.selectedAppDefaultRoute)
    ? (snap.selectedAppDefaultRoute as Record<string, unknown>)
    : null;
  if (effectiveRoute) {
    const rawDeviceId = typeof effectiveRoute.agentDeviceId === 'string' ? sanitizeAgentDeviceId(effectiveRoute.agentDeviceId) : null;
    if (effectiveRoute.harness === 'acp') {
      const fromRoute = sanitizePluginEngine({
        providerId: effectiveRoute.providerId,
        modelId: effectiveRoute.model,
        ...(rawDeviceId ? { deviceId: rawDeviceId } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(typeof effectiveRoute.effort === 'string' ? { effort: effectiveRoute.effort } : {}),
        ...(effectiveRoute.fastMode === true || effectiveRoute.fastMode === 'ultrafast' ? { fastMode: effectiveRoute.fastMode } : {}),
      });
      if (fromRoute) pluginEngine = fromRoute;
      if (!hasField('selectedOverlay')) pluginModel = null;
    } else if (rawDeviceId) {
      const routeVendor: SelectableVendor | null =
        effectiveRoute.harness === 'claude' ? 'cc' : effectiveRoute.harness === 'codex' ? 'codex' : effectiveRoute.harness === 'pi' ? 'pi' : null;
      const model = typeof effectiveRoute.model === 'string' ? effectiveRoute.model.trim() : '';
      const providerId = typeof effectiveRoute.providerId === 'string' ? effectiveRoute.providerId.trim() : '';
      if (routeVendor && model && providerId) {
        vendor = routeVendor;
        pluginEngine = null;
        if (!hasField('selectedOverlay')) pluginModel = null;
        const preservedName = base.remoteModelChoice?.deviceId === rawDeviceId
          ? base.remoteModelChoice.deviceName
          : (base.agentDeviceId === rawDeviceId ? base.agentDeviceName ?? undefined : undefined);
        agentDeviceId = isRemoteDraftTarget ? base.agentDeviceId : rawDeviceId;
        agentDeviceName = isRemoteDraftTarget ? base.agentDeviceName : (preservedName ?? null);
        remoteModelChoice = {
          deviceId: rawDeviceId,
          ...(preservedName ? { deviceName: preservedName } : {}),
          vendor: routeVendor,
          model,
          providerId,
          effort: (typeof effectiveRoute.effort === 'string' && effectiveRoute.effort.length > 0
            ? effectiveRoute.effort
            : nextLastByVendor[routeVendor].effort) as Effort,
          fastMode: effectiveRoute.fastMode === true || effectiveRoute.fastMode === 'ultrafast'
            ? effectiveRoute.fastMode
            : false,
          sourcePinned: !modelGroup,
        };
        remoteTargetSourcePinned = !modelGroup;
      }
    } else {
      pluginEngine = null;
      applyLocalBuiltInRoute(effectiveRoute);
    }
  }
  if (pluginEngine) {
    if (hasField('selectedPluginEngine') && !hasField('selectedOverlay')) pluginModel = null;
    pluginEngineSourcePinned = !modelGroup;
  } else {
    pluginEngineSourcePinned = false;
  }
  if (modelGroup) {
    sourcePinned = false;
  }
  const hasExplicitHostSelection = Boolean(
    pluginEngine
    || pluginModel
    || modelGroup
    || remoteModelChoice
    || Object.values(nextModelChosen).some(Boolean)
    || Object.keys(effortByModel).length > 0
    || Object.keys(fastModeByModel).length > 0,
  );
  let worktreeEnabled = base.worktreeEnabled;
  let worktreeMode = base.worktreeMode;
  let worktreePreferenceCustomized = base.worktreePreferenceCustomized;
  if (typeof snap.worktreeEnabled === 'boolean') {
    if (snap.worktreeEnabled === false) {
      worktreePreferenceCustomized = true;
      worktreeEnabled = false;
      worktreeMode = 'main';
    } else if (snap.worktreeMode !== 'on-demand') {
      worktreePreferenceCustomized = true;
      worktreeEnabled = true;
      worktreeMode = worktreeModeForPreference(true);
    } else if (snap.worktreeCustomized === true) {
      worktreePreferenceCustomized = true;
      worktreeEnabled = true;
      worktreeMode = 'on-demand';
    } else {
      worktreePreferenceCustomized = false;
      worktreeEnabled = DEFAULT_WORKTREE_ENABLED;
      worktreeMode = undefined;
    }
  }
  const next: NewMakerDraft = {
    ...base,
    vendor,
    ...(localBuiltinVendor ? { localBuiltinVendor } : {}),
    lastByVendor: nextLastByVendor,
    modelChosenByVendor: nextModelChosen,
    fastModeByModel,
    effortByModel,
    permissionMode,
    newChatDefaultPermissionMode,
    defaultTupleCustomized: base.defaultTupleCustomized || hasExplicitHostSelection,
    defaultTupleSelectionCustomized: base.defaultTupleSelectionCustomized || hasExplicitHostSelection,
    modelGroup,
    pluginModel,
    pluginEngine,
    sourcePinned,
    pluginEngineSourcePinned,
    remoteModelChoice,
    agentDeviceId,
    agentDeviceName,
    remoteTargetSourcePinned,
    worktreeEnabled,
    worktreePreferenceCustomized,
    ...(worktreeMode !== undefined ? { worktreeMode } : { worktreeMode: undefined }),
  };
  if (worktreeMode === undefined) delete next.worktreeMode;
  if (typeof window !== 'undefined') {
    try {
      const { remoteTargetSourcePinned: _windowLocalPinned, ...persistedDraft } = next;
      const stored = readStoredDraftRecord();
      const persistedRecord: Record<string, unknown> = {
        ...(stored ?? persistedDraft),
        ...defaultTuplePreferenceOf(next),
        vendor: persistedDraftVendor(activeDataOwnerId, next.vendor),
        worktreeEnabled: next.worktreeEnabled,
        worktreePreferenceCustomized: next.worktreePreferenceCustomized,
      };
      if (next.worktreeMode !== undefined) persistedRecord.worktreeMode = next.worktreeMode;
      else delete persistedRecord.worktreeMode;
      if (!next.localBuiltinVendor) delete persistedRecord.localBuiltinVendor;
      if (next.remoteModelChoice === undefined) delete persistedRecord.remoteModelChoice;
      if (hasField('selectedAppDefaultRoute') && !stored?.remoteHostId && !stored?.deviceLinkDeviceId) {
        persistedRecord.agentDeviceId = next.remoteModelChoice?.deviceId ?? null;
        persistedRecord.agentDeviceName = next.remoteModelChoice?.deviceName ?? null;
      }
      writeLegacyDraft(persistedRecord);
    } catch {
    }
  }
  currentDraft = next;
  preferenceSyncFallback = null;
  emit();
}

export function setWorktreePreference(enabled: boolean, mode?: WorktreeMode): void {
  const worktreeMode = worktreeModeForPreference(enabled, mode);
  const worktreeEnabled = enabled === true;
  const worktreePreferenceCustomized = true;
  if (typeof window !== 'undefined') {
    const stored = readStoredDraftRecord();
    const base = stored ?? { ...currentDraft, vendor: persistedDraftVendor(activeDataOwnerId, currentDraft.vendor) };
    if (
      stored?.worktreeMode !== worktreeMode
      || stored?.worktreeEnabled !== worktreeEnabled
      || stored?.worktreePreferenceCustomized !== worktreePreferenceCustomized
    ) {
      try {
        writeLegacyDraft({ ...base, worktreeEnabled, worktreeMode, worktreePreferenceCustomized });
        preferenceSyncFallback = null;
      } catch {
        preferenceSyncFallback = 'worktree-only';
      }
    } else {
      preferenceSyncFallback = null;
    }
  }
  currentDraft = {
    ...currentDraft,
    worktreeEnabled,
    worktreeMode,
    worktreePreferenceCustomized,
  };
  emit();
  recordHostDefaultsImportAction(() => setWorktreePreference(enabled, mode));
}

export function setProjectWorktreePreference(repoOrCwd: string, enabled: boolean, mode?: WorktreeMode): void {
  const key = normalizeWorktreeProjectKey(repoOrCwd);
  if (!key) {
    setWorktreePreference(enabled, mode);
    return;
  }
  writeProjectWorktreePreference(key, enabled === true, mode);
}

export function resetProjectWorktreePreference(repoOrCwd: string): void {
  const key = normalizeWorktreeProjectKey(repoOrCwd);
  if (key) writeProjectWorktreePreference(key, null);
}

export function resolveLocalWorktreeDefaults(
  draft: NewMakerDraft,
  workingDir: string | null | undefined,
  baseRepo: string | null,
) {
  const key = normalizeWorktreeProjectKey(workingDir);
  if (!key || key !== normalizeWorktreeProjectKey(baseRepo)) return undefined;
  const hasAmbiguousKey = [workingDir, baseRepo].some(path => {
    const directory = normalizeWorkingDirForStorage(path);
    return directory !== null && (directory !== directory.trim() || directory.includes('\\'));
  });
  if (hasAmbiguousKey) return undefined;
  return {
    mode: resolveProjectWorktreeMode(draft),
    overridden: Object.hasOwn(draft.worktreeEnabledByProject ?? {}, key),
    onChange: (mode: WorktreeMode) => setWorktreePreference(mode !== 'main', mode),
    onReset: () => resetProjectWorktreePreference(key),
  };
}

function writeProjectWorktreePreference(key: string, enabled: boolean | null, mode?: WorktreeMode): void {
  const stored = typeof window !== 'undefined' ? readStoredDraftRecord() : undefined;
  const mergedMap = stored
    ? sanitizeWorktreeEnabledByProject(stored.worktreeEnabledByProject)
    : { ...currentDraft.worktreeEnabledByProject };
  if (enabled === null) delete mergedMap[key];
  else mergedMap[key] = enabled;
  const previousModes = sanitizeWorktreeEnabledByProject(stored ? stored.worktreeOnDemandByProject : currentDraft.worktreeOnDemandByProject);
  const keys = Object.keys(mergedMap);
  if (keys.length > MAX_PROJECT_WORKTREE_PREFS) {
    for (const oldKey of keys.slice(0, keys.length - MAX_PROJECT_WORKTREE_PREFS)) {
      if (oldKey !== key) delete mergedMap[oldKey];
    }
  }
  const worktreeOnDemandByProject = Object.fromEntries(Object.keys(mergedMap)
    .filter(project => mergedMap[project] && (project === key ? mode === 'on-demand' : previousModes[project]))
    .map(project => [project, true]));
  if (typeof window !== 'undefined') {
    const base = stored ?? { ...currentDraft, vendor: persistedDraftVendor(activeDataOwnerId, currentDraft.vendor) };
    try {
      writeLegacyDraft({ ...base, worktreeEnabledByProject: mergedMap, worktreeOnDemandByProject });
      preferenceSyncFallback = null;
    } catch {
      preferenceSyncFallback = 'worktree-only';
    }
  }
  const latest = extractStoredWorktreePreference(stored);
  currentDraft = {
    ...(latest ? mergeStoredWorktreePreference(currentDraft, latest) : currentDraft),
    worktreeEnabledByProject: mergedMap,
    worktreeOnDemandByProject,
  };
  emit();
}

export function setNewChatDefaultPermissionMode(mode: PermissionMode | null): void {
  if (mode !== null && mode !== 'auto' && mode !== 'bypassPermissions') return;
  rebaseStoredDefaultTuplePreference();
  const lastByVendor = { ...currentDraft.lastByVendor };
  if (currentDraft.permissionMode == null) {
    for (const vendor of ALL_BUILTIN_VENDORS) {
      if (!lastByVendor[vendor].permissionModeCustomized) {
        lastByVendor[vendor] = { ...lastByVendor[vendor], permissionMode: mode ?? 'auto', permissionModeCustomized: false };
      }
    }
  }
  const pluginEngine =
    currentDraft.permissionMode == null
      ? syncPluginEnginePermission(currentDraft.pluginEngine, null)
      : currentDraft.pluginEngine;
  currentDraft = { ...currentDraft, newChatDefaultPermissionMode: mode, lastByVendor, pluginEngine };
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
  recordHostDefaultsImportAction(() => setNewChatDefaultPermissionMode(mode));
}

export function setNewBotDefaultPermissionMode(mode: 'auto' | 'bypassPermissions' | null): void {
  if (mode !== null && mode !== 'auto' && mode !== 'bypassPermissions') return;
  rebaseStoredDefaultTuplePreference();
  currentDraft = {
    ...currentDraft,
    newBotDefaultPermissionMode: mode === 'bypassPermissions' ? 'bypassPermissions' : null,
  };
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
}

export function setDraftPermissionMode(mode: PermissionMode): void {
  if (!isSharedPermissionMode(mode)) return;
  rebaseStoredDefaultTuplePreference();
  const lastByVendor = { ...currentDraft.lastByVendor };
  for (const vendor of ALL_BUILTIN_VENDORS) {
    lastByVendor[vendor] = {
      ...lastByVendor[vendor],
      permissionMode: resolveBuiltinVendorPermissionMode(vendor, mode),
      permissionModeCustomized: true,
    };
  }
  const pluginEngine = syncPluginEnginePermission(currentDraft.pluginEngine, mode);
  currentDraft = {
    ...currentDraft,
    permissionMode: mode,
    lastByVendor,
    pluginEngine,
  };
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
  recordHostDefaultsImportAction(() => setDraftPermissionMode(mode));
}

export function isOmittedHostAcpCollabIncompatibleWithLead(
  collab: CollabDraft,
  leadAgentDeviceId: string | null | undefined,
): boolean {
  return collab.worker === 'acp'
    && !collab.workerConfig?.executionDeviceId
    && collab.workerConfig?.agentDeviceId === undefined
    && leadAgentDeviceId != null;
}

export function patchDraft(patch: Partial<NewMakerDraft>): void {
  rebaseStoredDefaultTuplePreference();
  const normalizedPatch: Partial<NewMakerDraft> = { ...patch };
  delete normalizedPatch.newChatDefaultPermissionMode;
  delete normalizedPatch.newBotDefaultPermissionMode;
  delete normalizedPatch.worktreeEnabled;
  delete normalizedPatch.worktreeMode;
  delete normalizedPatch.worktreeOnDemandByProject;
  delete normalizedPatch.worktreePreferenceCustomized;
  delete normalizedPatch.worktreeEnabledByProject;
  if ('workingDir' in normalizedPatch) {
    normalizedPatch.workingDir = normalizeDraftWorkingDir(normalizedPatch.workingDir);
  }
  if ('remoteHostId' in normalizedPatch) {
    const remoteHostId = normalizedPatch.remoteHostId;
    normalizedPatch.remoteHostId =
      typeof remoteHostId === 'string' && remoteHostId.trim().length > 0
        ? remoteHostId.trim()
        : null;
  }
  const next: NewMakerDraft = { ...currentDraft, ...normalizedPatch };
  if ('workingDir' in normalizedPatch && next.workingDir != null) {
    next.explicitNoProject = false;
  }
  if ('workingDir' in patch && next.workingDir == null) {
    next.remoteHostId = null;
  } else if ('workingDir' in patch && !('remoteHostId' in patch)) {
    next.remoteHostId = null;
  }
  if ('workingDir' in patch && !('deviceLinkDeviceId' in patch)) {
    next.deviceLinkDeviceId = null;
    next.deviceLinkDeviceName = null;
  }
  if (next.remoteHostId != null) {
    next.agentDeviceId = null;
    next.agentDeviceName = null;
  } else if ('agentDeviceId' in normalizedPatch) {
    const agentDeviceId = normalizedPatch.agentDeviceId;
    next.agentDeviceId =
      typeof agentDeviceId === 'string' && agentDeviceId.trim().length > 0 ? agentDeviceId.trim() : null;
    if (next.agentDeviceId == null) next.agentDeviceName = null;
  } else if (currentDraft.deviceLinkDeviceId !== next.deviceLinkDeviceId) {
    next.agentDeviceId = null;
    next.agentDeviceName = null;
  }
  if (next.agentDeviceId != null && next.agentDeviceId === next.deviceLinkDeviceId) {
    next.agentDeviceId = null;
    next.agentDeviceName = null;
  }
  const wasRemoteTarget = !!(currentDraft.deviceLinkDeviceId || currentDraft.remoteHostId);
  if (!next.deviceLinkDeviceId && !next.remoteHostId && wasRemoteTarget && !('agentDeviceId' in normalizedPatch)) {
    next.agentDeviceId = next.remoteModelChoice?.deviceId ?? null;
    next.agentDeviceName = next.remoteModelChoice?.deviceName ?? null;
  }
  if (!wasRemoteTarget && !next.deviceLinkDeviceId && !next.remoteHostId &&
      'agentDeviceId' in normalizedPatch && next.remoteModelChoice?.deviceId !== next.agentDeviceId) {
    delete next.remoteModelChoice;
  }
  if ('remoteModelChoice' in normalizedPatch && next.remoteModelChoice) {
    if (!next.localBuiltinVendor) {
      next.localBuiltinVendor = normalizeLocalBuiltinVendor(persistedDraftVendor(activeDataOwnerId, currentDraft.vendor));
    }
    next.vendor = next.remoteModelChoice.vendor;
  }
  if ('vendor' in normalizedPatch && !next.remoteModelChoice && !next.agentDeviceId && !next.deviceLinkDeviceId) {
    next.localBuiltinVendor = normalizeLocalBuiltinVendor(next.vendor);
  }
  const clearedRemoteDefault =
    (Boolean(currentDraft.remoteModelChoice) && !next.remoteModelChoice) ||
    (Boolean(currentDraft.pluginEngine) && !next.pluginEngine);
  if (clearedRemoteDefault && !('vendor' in normalizedPatch) && next.localBuiltinVendor) {
    next.vendor = next.localBuiltinVendor;
  }
  if (!next.pluginEngine) {
    next.pluginEngineSourcePinned = false;
  }
  const taskTargetChanged =
    currentDraft.deviceLinkDeviceId !== next.deviceLinkDeviceId ||
    currentDraft.remoteHostId !== next.remoteHostId;
  const isRemoteTaskTarget = Boolean(next.deviceLinkDeviceId || next.remoteHostId);
  if (taskTargetChanged) {
    next.remoteTargetSourcePinned = false;
  }
  if (isRemoteTaskTarget) {
    if ('sourcePinned' in normalizedPatch) {
      next.remoteTargetSourcePinned = normalizedPatch.sourcePinned === true;
      next.sourcePinned = currentDraft.sourcePinned;
    }
  } else if (
    next.pluginEngine &&
    'sourcePinned' in normalizedPatch &&
    !('pluginEngineSourcePinned' in normalizedPatch)
  ) {
    next.pluginEngineSourcePinned = normalizedPatch.sourcePinned === true;
    next.sourcePinned = currentDraft.sourcePinned;
  } else if (
    'sourcePinned' in normalizedPatch &&
    normalizedPatch.sourcePinned === false &&
    next.remoteModelChoice &&
    !('remoteModelChoice' in normalizedPatch)
  ) {
    next.remoteModelChoice = { ...next.remoteModelChoice, sourcePinned: false };
    next.sourcePinned = currentDraft.sourcePinned;
  }
  if (
    next.collab.worker === 'acp'
    && (next.remoteHostId
      || isSharedTaskPeer(next.deviceLinkDeviceId ?? '')
      || currentDraft.deviceLinkDeviceId !== next.deviceLinkDeviceId
      || isOmittedHostAcpCollabIncompatibleWithLead(next.collab, next.agentDeviceId))
  ) {
    next.collab = defaultCollab();
  } else if (currentDraft.deviceLinkDeviceId !== next.deviceLinkDeviceId && next.collab.workerConfig) {
    next.collab = { ...next.collab, workerConfig: undefined };
  }
  const persistTeam = 'collab' in normalizedPatch && Boolean(currentDraft.collab.team || next.collab.team);
  currentDraft = next;
  scheduleWrite({ preserveStoredWorktreePreference: true, preserveStoredDefaultTuplePreference: false, persistTeam });
  emit();
  const sharedPatch = extractSharedDefaultsPatch(patch);
  if (sharedPatch) {
    recordHostDefaultsImportAction(() => patchDraft(sharedPatch));
  }
}

export interface PluginEngineEffortExpectedRouting {
  modelGroupId: string | null;
  modelGroupDeviceId: string | null;
  sourcePinned: boolean;
}

function rebaseFromSingleStoredSnapshot(): boolean {
  const record = readStoredDraftRecord();
  if (!record) return false;
  const sanitized = sanitize(record);
  let changed = applyStoredWorktreePreference(
    extractStoredWorktreePreference(record, sanitized),
  );
  const storedTuple = defaultTuplePreferenceOf(sanitized);
  if (!hasSameDefaultTuplePreference(storedTuple, defaultTuplePreferenceOf(currentDraft))) {
    currentDraft = mergeStoredTuple(storedTuple);
    changed = true;
  }
  return changed;
}

export function updatePluginEngineEffortIfCurrent(
  selection: Pick<PluginEngineSelection, 'providerId' | 'deviceId' | 'modelId' | 'effort' | 'fastMode'>,
  expectedRouting?: PluginEngineEffortExpectedRouting,
): boolean {
  const rebased = rebaseFromSingleStoredSnapshot();
  const previous = currentDraft.pluginEngine;
  const matchesEngine =
    Boolean(previous)
    && previous!.providerId === selection.providerId
    && (previous!.deviceId ?? null) === (selection.deviceId ?? null)
    && previous!.modelId === selection.modelId;
  const matchesRouting =
    !expectedRouting
    || (
      (currentDraft.modelGroup?.id ?? null) === expectedRouting.modelGroupId
      && (currentDraft.modelGroup?.deviceId ?? null) === expectedRouting.modelGroupDeviceId
      && isDraftSourcePinned(currentDraft) === expectedRouting.sourcePinned
    );
  if (!matchesEngine || !matchesRouting) {
    if (rebased) emit();
    return false;
  }
  currentDraft = {
    ...currentDraft,
    pluginEngine: withPluginEngineConfig(previous!, selection),
  };
  scheduleWrite({
    preserveStoredWorktreePreference: false,
    preserveStoredDefaultTuplePreference: false,
  });
  emit();
  const clonedSelection = structuredClone(selection);
  const clonedRouting = expectedRouting ? structuredClone(expectedRouting) : undefined;
  recordHostDefaultsImportAction(() => {
    updatePluginEngineEffortIfCurrent(clonedSelection, clonedRouting);
  });
  return true;
}

export function clearUnavailableRemoteAgentDevice(expectedDeviceId: string): boolean {
  const targetDeviceId = expectedDeviceId.trim();
  if (!targetDeviceId) return false;
  const rebased = rebaseFromSingleStoredSnapshot();
  const isLocalTaskDraft = !currentDraft.deviceLinkDeviceId && !currentDraft.remoteHostId;
  const matchesRemoteChoice = isLocalTaskDraft && currentDraft.remoteModelChoice?.deviceId === targetDeviceId;
  const matchesAgentDevice = currentDraft.agentDeviceId === targetDeviceId;
  if (!matchesRemoteChoice && !matchesAgentDevice) {
    if (rebased) emit();
    return false;
  }
  const next: NewMakerDraft = {
    ...currentDraft,
    ...(matchesAgentDevice ? { agentDeviceId: null, agentDeviceName: null } : {}),
  };
  if (matchesRemoteChoice) {
    delete next.remoteModelChoice;
    next.agentDeviceId = null;
    next.agentDeviceName = null;
    if (next.localBuiltinVendor) {
      next.vendor = next.localBuiltinVendor;
    }
  }
  currentDraft = next;
  scheduleWrite({
    preserveStoredWorktreePreference: false,
    preserveStoredDefaultTuplePreference: false,
  });
  emit();
  recordHostDefaultsImportAction(() => {
    clearUnavailableRemoteAgentDevice(expectedDeviceId);
  });
  return true;
}

export function clearUnavailableRemotePluginEngine(expected: {
  deviceId: string;
  providerId: string;
  modelId: string;
}): boolean {
  const targetDeviceId = expected.deviceId.trim();
  if (!targetDeviceId) return false;
  const rebased = rebaseFromSingleStoredSnapshot();
  const currentPlugin = currentDraft.pluginEngine;
  if (
    !currentPlugin ||
    currentPlugin.deviceId !== targetDeviceId ||
    currentPlugin.providerId !== expected.providerId ||
    currentPlugin.modelId !== expected.modelId
  ) {
    if (rebased) emit();
    return false;
  }
  const next: NewMakerDraft = {
    ...currentDraft,
    pluginEngine: null,
    pluginEngineSourcePinned: false,
  };
  if (next.localBuiltinVendor) {
    next.vendor = next.localBuiltinVendor;
  }
  currentDraft = next;
  scheduleWrite({
    preserveStoredWorktreePreference: false,
    preserveStoredDefaultTuplePreference: false,
  });
  emit();
  const clonedExpected = { ...expected };
  recordHostDefaultsImportAction(() => {
    clearUnavailableRemotePluginEngine(clonedExpected);
  });
  return true;
}

export function resetDraftWorkspaceTargets(
  { explicitNoProject = true }: { explicitNoProject?: boolean } = {},
): void {
  patchDraft({
    workingDir: null,
    explicitNoProject,
    extraDirs: [],
    writableDirs: [],
    collab: { ...currentDraft.collab, enabled: false, team: undefined },
  });
}

export function patchCollab(patch: Partial<CollabDraft>): void {
  patchDraft({ collab: { ...currentDraft.collab, ...patch } });
}

export function switchVendor(next: MakerVendor, options?: { remoteFollow?: boolean; userSelected?: boolean }): void {
  if (options?.userSelected) markRemoteDraftEngineManuallySelected();
  if (!options?.remoteFollow) {
    rebaseStoredDefaultTuplePreference();
  }
  const isLocalSwitch =
    !options?.remoteFollow &&
    !currentDraft.remoteModelChoice &&
    !currentDraft.agentDeviceId &&
    !currentDraft.deviceLinkDeviceId;
  const nextLocalBuiltinVendor = isLocalSwitch
    ? normalizeLocalBuiltinVendor(next)
    : (currentDraft.localBuiltinVendor ?? normalizeLocalBuiltinVendor(persistedDraftVendor(activeDataOwnerId, currentDraft.vendor)));
  if (currentDraft.vendor === next && currentDraft.localBuiltinVendor === nextLocalBuiltinVendor) return;
  currentDraft = {
    ...currentDraft,
    vendor: next,
    localBuiltinVendor: nextLocalBuiltinVendor,
  };
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
  const clonedOptions = options ? { ...options } : undefined;
  recordHostDefaultsImportAction(() => switchVendor(next, clonedOptions));
}

export function readLocalBuiltinFallbackRoute(draft: NewMakerDraft): ModelRoute | null {
  const localVendor = draft.localBuiltinVendor ?? draft.vendor;
  const prefs = draft.lastByVendor[localVendor];
  if (prefs.modelSelectionPending) return null;
  return {
    harness: localVendor === 'cc' || localVendor === 'orca' ? 'claude' : localVendor,
    model: prefs.model,
    providerId: prefs.providerId ?? null,
    effort: prefs.effort ?? '',
    fastMode: (draft.fastModeByModel[prefs.model] ?? false),
  };
}

export function readAppDefaultModelRoute(draft: NewMakerDraft): BotModelRoute | null {
  const localModelGroup = draft.modelGroup?.type === 'route' && !draft.modelGroup.deviceId ? draft.modelGroup.id : undefined;
  if (draft.pluginEngine) {
    return {
      harness: 'acp',
      providerId: draft.pluginEngine.providerId,
      model: draft.pluginEngine.modelId,
      effort: draft.pluginEngine.effort ?? '',
      fastMode: draft.pluginEngine.fastMode ?? false,
      ...(draft.pluginEngine.deviceId ? { agentDeviceId: draft.pluginEngine.deviceId } : {}),
      ...(localModelGroup ? { modelGroup: localModelGroup } : {}),
    };
  }
  if (draft.remoteModelChoice) {
    const choice = draft.remoteModelChoice;
    return {
      harness: choice.vendor === 'cc' || choice.vendor === 'orca' ? 'claude' : choice.vendor,
      providerId: choice.providerId,
      model: choice.model,
      effort: choice.effort ?? '',
      fastMode: choice.fastMode,
      agentDeviceId: choice.deviceId,
      ...(localModelGroup ? { modelGroup: localModelGroup } : {}),
    };
  }
  const local = readLocalBuiltinFallbackRoute(draft);
  return local?.model ? { ...local, ...(localModelGroup ? { modelGroup: localModelGroup } : {}) } : null;
}

export function isDraftSourcePinned(
  draft: Pick<
    NewMakerDraft,
    'deviceLinkDeviceId' | 'remoteHostId' | 'sourcePinned' | 'remoteTargetSourcePinned' | 'remoteModelChoice' | 'pluginEngine' | 'pluginEngineSourcePinned'
  >,
): boolean {
  if (draft.deviceLinkDeviceId || draft.remoteHostId) {
    return draft.remoteTargetSourcePinned === true;
  }
  if (draft.pluginEngine) {
    return typeof draft.pluginEngineSourcePinned === 'boolean'
      ? draft.pluginEngineSourcePinned
      : draft.sourcePinned === true;
  }
  if (draft.remoteModelChoice) {
    return typeof draft.remoteModelChoice.sourcePinned === 'boolean'
      ? draft.remoteModelChoice.sourcePinned
      : draft.sourcePinned === true;
  }
  return draft.sourcePinned === true;
}

export function appDefaultModelRouteForDraft(draft: NewMakerDraft): BotModelRoute | undefined {
  return readAppDefaultModelRoute(draft) ?? undefined;
}

export function prepareAppDefaultProviderDeletion(providerId: string, ownerStamp: DataOwnerPushStamp): () => void {
  const owner = getDataOwnerGeneration();
  const isCurrent = () => owner.dataOwnerId === ownerStamp.dataOwnerId
    && owner.generation === ownerStamp.ownerGeneration
    && isDataOwnerPushStampCurrent(ownerStamp) && activeDataOwnerId === ownerStamp.dataOwnerId;
  if (!providerId || !isCurrent()) return () => {};
  return () => {
    if (!isCurrent()) return;
    const base = getDraftForPreferenceSync();
    const nextLastByVendor: Record<MakerVendor, VendorPrefs> = { ...base.lastByVendor };
    const changedVendors: MakerVendor[] = [];
    for (const slotVendor of ALL_BUILTIN_VENDORS) {
      const slot = base.lastByVendor[slotVendor];
      if (slot.providerId === providerId && !slot.modelSelectionPending) {
        nextLastByVendor[slotVendor] = { ...slot, modelSelectionPending: true as const };
        changedVendors.push(slotVendor);
      }
    }
    if (changedVendors.length === 0) return;
    const next = {
      ...base,
      defaultTupleCustomized: true,
      defaultTupleSelectionCustomized: true,
      lastByVendor: nextLastByVendor,
    };
    try {
      writeLegacyDraft(next);
    } catch (error) {
      for (const slotVendor of changedVendors) {
        unpersistedProviderDeletions.set(slotVendor, { ownerStamp, providerId });
      }
      currentDraft = mergeStoredTuple(defaultTuplePreferenceOf(next));
      preferenceSyncFallback = 'full-draft';
      emit();
      throw error;
    }
    currentDraft = mergeStoredTuple(defaultTuplePreferenceOf(next));
    preferenceSyncFallback = null;
    emit();
  };
}

export function applyAppDefaultModelSelection(selection: AppDefaultModelSelection): boolean {
  if (!isDataOwnerPushStampCurrent(selection.ownerStamp)
    || activeDataOwnerId !== selection.ownerStamp.dataOwnerId
    || Date.now() > selection.expiresAt) return false;
  const stored = readStoredDraftRecord();
  const base = stored ? sanitize(stored) : currentDraft;
  const current = readAppDefaultModelRoute(base);
  const currentOverlay: AppDefaultModelOverlay = {
    modelGroupId: base.modelGroup?.id ?? null,
    pluginModel: base.pluginModel
      ? { pluginId: base.pluginModel.pluginId, modelId: base.pluginModel.modelId }
      : null,
  };
  const route = selection.route;
  const nextModelGroup: ModelGroupSelection | null = route.modelGroup ? { type: 'route', id: route.modelGroup } : null;
  const expectedOverlay: AppDefaultModelOverlay = selection.expectedOverlay ?? {
    modelGroupId: selection.expectedRoute?.modelGroup ?? null,
    pluginModel: null,
  };
  const targetOverlay: AppDefaultModelOverlay = {
    modelGroupId: nextModelGroup?.id ?? null,
    pluginModel: null,
  };
  const matchesExpected = sameModelRoute(current, selection.expectedRoute)
    && sameAppDefaultModelOverlay(currentOverlay, expectedOverlay);
  const alreadyTarget = sameModelRoute(current, selection.route)
    && sameAppDefaultModelOverlay(currentOverlay, targetOverlay);
  if (!matchesExpected && !alreadyTarget) return false;
  const preservedLocalVendor = base.localBuiltinVendor
    ?? normalizeLocalBuiltinVendor(persistedDraftVendor(activeDataOwnerId, base.vendor));
  let next: NewMakerDraft;
  if (route.harness === 'acp') {
    if (route.effort && !isPluginEngineEffort(route.effort)) return false;
    const permissionMode = base.permissionMode ?? base.pluginEngine?.permissionMode ?? getDraftPermissionPreference(base);
    const pluginEngine = sanitizePluginEngine({
      providerId: route.providerId,
      ...(route.agentDeviceId ? { deviceId: route.agentDeviceId } : {}),
      modelId: route.model.trim(),
      ...(isPluginEnginePermissionModeId(permissionMode) ? { permissionMode } : {}),
      ...(isPluginEngineEffort(route.effort) ? { effort: route.effort } : {}),
      fastMode: route.fastMode,
    });
    if (!pluginEngine) return false;
    next = {
      ...base,
      ...(base.vendor === 'orca' ? { vendor: 'cc' as const } : {}),
      localBuiltinVendor: preservedLocalVendor,
      pluginEngine,
      pluginEngineSourcePinned: !nextModelGroup,
      pluginModel: null,
      modelGroup: nextModelGroup,
      remoteModelChoice: undefined,
      agentDeviceId: null,
      agentDeviceName: null,
      defaultTupleCustomized: true,
      defaultTupleSelectionCustomized: true,
    };
  } else if (route.agentDeviceId) {
    const deviceId = route.agentDeviceId.trim();
    if (!deviceId || !/^[A-Za-z0-9_.:-]{1,128}$/.test(deviceId)
      || (isProviderShareAgentDeviceId(deviceId) && !/^share:[A-Za-z0-9]/.test(deviceId))) return false;
    if (!route.providerId || !route.model.trim()) return false;
    const vendor = route.harness === 'claude' ? 'cc' : route.harness;
    const deviceName = selection.deviceName?.trim()
      || (base.remoteModelChoice?.deviceId === deviceId ? base.remoteModelChoice.deviceName : undefined);
    next = {
      ...base,
      vendor,
      localBuiltinVendor: preservedLocalVendor,
      pluginEngine: null,
      pluginEngineSourcePinned: false,
      pluginModel: null,
      modelGroup: nextModelGroup,
      agentDeviceId: base.remoteHostId ? null : deviceId,
      agentDeviceName: base.remoteHostId ? null : (deviceName ?? null),
      remoteModelChoice: {
        deviceId,
        ...(deviceName ? { deviceName } : {}),
        vendor,
        model: route.model.trim(),
        providerId: route.providerId,
        effort: route.effort as Effort,
        fastMode: route.fastMode,
        sourcePinned: !nextModelGroup,
      },
      defaultTupleCustomized: true,
      defaultTupleSelectionCustomized: true,
    };
  } else {
    if (!route.model.trim()) return false;
    const vendor = route.harness === 'claude' ? 'cc' : route.harness;
    next = {
      ...base,
      vendor,
      localBuiltinVendor: normalizeLocalBuiltinVendor(vendor),
      pluginEngine: null,
      pluginEngineSourcePinned: false,
      pluginModel: null,
      modelGroup: nextModelGroup,
      sourcePinned: !nextModelGroup,
      remoteModelChoice: undefined,
      agentDeviceId: null,
      agentDeviceName: null,
      defaultTupleCustomized: true,
      defaultTupleSelectionCustomized: true,
      modelChosenByVendor: { ...base.modelChosenByVendor, [vendor]: true },
      lastByVendor: { ...base.lastByVendor, [vendor]: { ...base.lastByVendor[vendor],
        model: route.model, providerId: route.providerId, effort: route.effort as Effort, modelSelectionPending: undefined } },
      effortByModel: { ...base.effortByModel, [route.model]: route.effort as Effort },
      fastModeByModel: { ...base.fastModeByModel, [route.model]: route.fastMode },
    };
  }
  try {
    writeLegacyDraft(next);
  } catch { return false; }
  if (route.harness !== 'acp' && !route.agentDeviceId) {
    unpersistedProviderDeletions.delete(next.vendor);
  }
  const merged = mergeStoredTuple(defaultTuplePreferenceOf(next));
  currentDraft = {
    ...merged,
    vendor: next.vendor,
    effortByModel: next.effortByModel,
    fastModeByModel: next.fastModeByModel,
    ...(!merged.deviceLinkDeviceId && !merged.remoteHostId
      ? { agentDeviceId: next.agentDeviceId, agentDeviceName: next.agentDeviceName }
      : {}),
  };
  preferenceSyncFallback = null;
  emit();
  return true;
}

let pendingLocalPluginEngineNavigation = false;
let skipNextDraftMoveOnStorageKeyChange = false;

export function consumePendingLocalPluginEngineNavigation(): boolean {
  if (!pendingLocalPluginEngineNavigation) return false;
  pendingLocalPluginEngineNavigation = false;
  return true;
}

export function consumeSkipDraftMoveOnStorageKeyChange(): boolean {
  if (!skipNextDraftMoveOnStorageKeyChange) return false;
  skipNextDraftMoveOnStorageKeyChange = false;
  return true;
}

export function clearSkipDraftMoveOnStorageKeyChange(): void {
  skipNextDraftMoveOnStorageKeyChange = false;
}

export function applyRemoteDraftModelGroupPreference(
  selection: { type: 'route'; id: string } | null,
): boolean {
  rebaseStoredDefaultTuplePreference();
  if (selection === null) {
    if (currentDraft.modelGroup === null) return false;
    currentDraft = {
      ...currentDraft,
      modelGroup: null,
    };
    scheduleWrite({ preserveStoredDefaultTuplePreference: false });
    emit();
    return true;
  }
  const valid = sanitizeLocalDraftModelGroupSelection(selection);
  if (!valid) return false;
  if (isExpandedModelGroupId(valid.id)) {
    const remoteChoice = currentDraft.remoteModelChoice;
    const alreadyAttached =
      currentDraft.modelGroup?.type === 'route'
      && currentDraft.modelGroup.id === valid.id
      && !currentDraft.modelGroup.deviceId
      && currentDraft.pluginModel === null
      && currentDraft.sourcePinned === false
      && !currentDraft.pluginEngineSourcePinned
      && (!remoteChoice || remoteChoice.sourcePinned === false)
      && currentDraft.defaultTupleCustomized
      && currentDraft.defaultTupleSelectionCustomized;
    if (alreadyAttached) return false;
    const next: NewMakerDraft = {
      ...currentDraft,
      modelGroup: valid,
      pluginModel: null,
      sourcePinned: false,
      pluginEngineSourcePinned: false,
      defaultTupleCustomized: true,
      defaultTupleSelectionCustomized: true,
      ...(remoteChoice ? { remoteModelChoice: { ...remoteChoice, sourcePinned: false } } : {}),
    };
    currentDraft = next;
    scheduleWrite({ preserveStoredDefaultTuplePreference: false });
    emit();
    return true;
  }
  const isLocalTaskDraft = !currentDraft.deviceLinkDeviceId && !currentDraft.remoteHostId;
  const alreadyActive =
    currentDraft.modelGroup?.type === 'route'
    && currentDraft.modelGroup.id === valid.id
    && !currentDraft.modelGroup.deviceId
    && currentDraft.pluginModel === null
    && currentDraft.pluginEngine === null
    && !currentDraft.pluginEngineSourcePinned
    && !currentDraft.remoteModelChoice
    && currentDraft.sourcePinned === false
    && currentDraft.defaultTupleCustomized
    && currentDraft.defaultTupleSelectionCustomized
    && (!isLocalTaskDraft || currentDraft.agentDeviceId === null);
  if (alreadyActive) return false;
  const clearedRemoteDefault =
    Boolean(currentDraft.remoteModelChoice) || Boolean(currentDraft.pluginEngine);
  const next: NewMakerDraft = {
    ...currentDraft,
    modelGroup: valid,
    sourcePinned: false,
    pluginModel: null,
    pluginEngine: null,
    pluginEngineSourcePinned: false,
    defaultTupleCustomized: true,
    defaultTupleSelectionCustomized: true,
    ...(isLocalTaskDraft ? { agentDeviceId: null, agentDeviceName: null } : {}),
    ...(clearedRemoteDefault && currentDraft.localBuiltinVendor
      ? { vendor: currentDraft.localBuiltinVendor }
      : {}),
  };
  delete next.remoteModelChoice;
  currentDraft = next;
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
  return true;
}

export interface AgentDeviceModelChoice {
  agentDeviceId: string;
  agentDeviceName?: string | null;
  agent: 'claude-code' | 'codex' | 'pi';
  providerId: string;
  model: string;
  effort: Effort;
  fastMode: boolean | 'ultrafast';
}

export function applyAgentDeviceModelChoice(choice: AgentDeviceModelChoice): boolean {
  const clonedChoice = structuredClone(choice);
  return runWithHostDefaultsImportRecord(
    () => {
      applyAgentDeviceModelChoice(clonedChoice);
    },
    () => {
      const agentDeviceId = sanitizeAgentDeviceId(choice.agentDeviceId);
      const providerId = choice.providerId.trim();
      const model = choice.model.trim();
      if (!agentDeviceId || !providerId || !model) return false;
      const vendor: MakerVendor = choice.agent === 'claude-code' ? 'cc' : choice.agent;
      rebaseStoredDefaultTuplePreference();
      const knownName = currentDraft.remoteModelChoice?.deviceId === agentDeviceId
        ? currentDraft.remoteModelChoice.deviceName
        : undefined;
      const agentDeviceName = (typeof choice.agentDeviceName === 'string' && choice.agentDeviceName.trim()) || knownName;
      const isLocalTaskDraft = !currentDraft.deviceLinkDeviceId && !currentDraft.remoteHostId;
      patchDraft({ pluginModel: null, modelGroup: null, pluginEngine: null });
      patchDraft({
        ...(isLocalTaskDraft ? { agentDeviceId, agentDeviceName: agentDeviceName ?? null } : {}),
        remoteModelChoice: {
          deviceId: agentDeviceId,
          ...(agentDeviceName ? { deviceName: agentDeviceName } : {}),
          vendor,
          model,
          providerId,
          effort: choice.effort,
          fastMode: choice.fastMode,
          sourcePinned: true,
        },
      });
      switchVendor(vendor, { userSelected: true });
      return true;
    },
    applied => applied,
  );
}

export function applyRemoteDraftPluginEnginePreference(
  selection: {
    providerId: string;
    modelId: string;
    effort?: string;
    fastMode?: boolean | 'ultrafast';
    deviceId?: string;
  } | null,
): boolean {
  rebaseStoredDefaultTuplePreference();
  if (selection === null) {
    if (currentDraft.pluginEngine === null) return false;
    currentDraft = {
      ...currentDraft,
      pluginEngine: null,
      pluginEngineSourcePinned: false,
    };
    scheduleWrite({ preserveStoredDefaultTuplePreference: false });
    emit();
    return true;
  }
  const providerId = selection.providerId.trim();
  const modelId = selection.modelId.trim();
  if (!pluginEngineKeyFromProviderId(providerId) || !modelId) return false;
  const deviceId = typeof selection.deviceId === 'string' && selection.deviceId.trim()
    ? selection.deviceId.trim()
    : undefined;
  const previous = currentDraft.pluginEngine;
  const sameEngineModel =
    previous?.providerId === providerId &&
    previous.modelId === modelId &&
    (previous.deviceId ?? undefined) === deviceId;
  const effort = isPluginEngineEffort(selection.effort)
    ? selection.effort
    : sameEngineModel
      ? previous?.effort
      : undefined;
  const fastMode = selection.fastMode ?? (sameEngineModel ? previous?.fastMode : undefined);
  const permissionMode = currentDraft.permissionMode ?? previous?.permissionMode ?? getDraftPermissionPreference(currentDraft);
  const nextPluginEngine: PluginEngineSelection = {
    providerId,
    modelId,
    ...(deviceId ? { deviceId } : {}),
    ...(isPluginEnginePermissionModeId(permissionMode) ? { permissionMode } : {}),
    ...(effort ? { effort } : {}),
    ...(fastMode ? { fastMode } : {}),
  };
  const isLocalTaskDraft = !currentDraft.deviceLinkDeviceId && !currentDraft.remoteHostId;
  const alreadyActive =
    JSON.stringify(currentDraft.pluginEngine) === JSON.stringify(nextPluginEngine)
    && currentDraft.pluginModel === null
    && currentDraft.modelGroup === null
    && currentDraft.pluginEngineSourcePinned === true
    && !currentDraft.remoteModelChoice
    && currentDraft.defaultTupleCustomized
    && currentDraft.defaultTupleSelectionCustomized
    && (!isLocalTaskDraft || currentDraft.agentDeviceId === null);
  if (alreadyActive) return false;
  const next: NewMakerDraft = {
    ...currentDraft,
    ...(currentDraft.vendor === 'orca' ? { vendor: 'cc' } : {}),
    pluginEngine: nextPluginEngine,
    pluginModel: null,
    modelGroup: null,
    pluginEngineSourcePinned: true,
    defaultTupleCustomized: true,
    defaultTupleSelectionCustomized: true,
    ...(isLocalTaskDraft ? { agentDeviceId: null, agentDeviceName: null } : {}),
  };
  delete next.remoteModelChoice;
  currentDraft = next;
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
  return true;
}

function localTaskTargetPatch(draft: NewMakerDraft): Partial<NewMakerDraft> {
  if (!draft.deviceLinkDeviceId && !draft.remoteHostId) return {};
  return {
    deviceLinkDeviceId: null,
    deviceLinkDeviceName: null,
    remoteHostId: null,
    workingDir: null,
    explicitNoProject: false,
  };
}

export function applyPluginEngineDraftRoute(route: {
  providerId: string;
  modelId: string;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
}): boolean {
  const clonedRoute = structuredClone(route);
  return runWithHostDefaultsImportRecord(
    () => {
      applyPluginEngineDraftRoute(clonedRoute);
    },
    () => {
      if (!pluginEngineKeyFromProviderId(route.providerId) || !route.modelId.trim()) return false;
      rebaseStoredDefaultTuplePreference();
      const current = getDraft();
      const previous = current.pluginEngine;
      const effort = isPluginEngineEffort(route.effort) ? route.effort : previous?.effort;
      const permissionMode = current.permissionMode ?? previous?.permissionMode ?? getDraftPermissionPreference(current);
      if (current.deviceLinkDeviceId) skipNextDraftMoveOnStorageKeyChange = true;
      patchDraft({
        ...(current.vendor === 'orca' ? { vendor: 'cc' } : {}),
        pluginEngine: {
          providerId: route.providerId,
          modelId: route.modelId,
          ...(isPluginEnginePermissionModeId(permissionMode) ? { permissionMode } : {}),
          ...(effort ? { effort } : {}),
          ...(route.fastMode ? { fastMode: route.fastMode } : {}),
        },
        pluginModel: null,
        modelGroup: null,
        pluginEngineSourcePinned: true,
        ...(current.agentDeviceId ? { agentDeviceId: null, agentDeviceName: null } : {}),
        ...localTaskTargetPatch(current),
      });
      pendingLocalPluginEngineNavigation = true;
      return true;
    },
    applied => applied,
  );
}

export function applyLocalBuiltinDraftRoute(
  vendor: MakerVendor,
  prefs: Pick<VendorPrefs, 'model' | 'providerId'> & { effort?: Effort },
): void {
  const clonedPrefs = structuredClone(prefs);
  runWithHostDefaultsImportRecord(
    () => applyLocalBuiltinDraftRoute(vendor, clonedPrefs),
    () => {
      rebaseStoredDefaultTuplePreference();
      resetRemoteDraftEngineFollow();
      if (currentDraft.deviceLinkDeviceId) skipNextDraftMoveOnStorageKeyChange = true;
      patchDraft({
        pluginEngine: null,
        pluginModel: null,
        modelGroup: null,
        remoteModelChoice: undefined,
        agentDeviceId: null,
        agentDeviceName: null,
        ...localTaskTargetPatch(currentDraft),
        sourcePinned: true,
      });
      patchVendorPrefs(vendor, prefs, { selectVendor: true });
      pendingLocalPluginEngineNavigation = true;
    },
  );
}

export function fallbackUnavailableVendor(
  availableVendors: ReadonlySet<MakerVendor>,
  options?: { differentCatalog?: boolean },
): boolean {
  rebaseStoredDefaultTuplePreference();
  if (currentDraft.defaultTupleSelectionCustomized && !options?.differentCatalog) return false;
  const currentVendor = currentDraft.vendor;
  if (availableVendors.has(currentVendor)) return false;
  const fallback = (['cc', 'codex', 'pi'] as const).find((vendor) =>
    availableVendors.has(vendor),
  );
  if (!fallback) return false;
  switchVendor(fallback);
  return true;
}

export interface SuggestedDefaultTuple {
  vendor: Extract<MakerVendor, 'cc' | 'codex' | 'pi'>;
  providerId: string;
  model: string;
  effort?: Effort | null;
}

export function applySuggestedDefaultTuple(tuple: SuggestedDefaultTuple): boolean {
  rebaseStoredDefaultTuplePreference();
  if (currentDraft.defaultTupleCustomized) return false;
  const previous = currentDraft.lastByVendor[tuple.vendor];
  const nextPrefs: VendorPrefs = {
    ...previous,
    model: tuple.model,
    providerId: tuple.providerId,
    ...(tuple.effort ? { effort: tuple.effort } : {}),
  };
  if (
    currentDraft.vendor === tuple.vendor &&
    previous.model === nextPrefs.model &&
    previous.providerId === nextPrefs.providerId &&
    previous.effort === nextPrefs.effort
  ) {
    return false;
  }
  currentDraft = {
    ...currentDraft,
    vendor: tuple.vendor,
    ...(!currentDraft.remoteModelChoice ? { localBuiltinVendor: tuple.vendor } : {}),
    lastByVendor: { ...currentDraft.lastByVendor, [tuple.vendor]: nextPrefs },
  };
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
  return true;
}

export function applySilentSwitchDraftTuple(from: MakerVendor, tuple: SuggestedDefaultTuple): boolean {
  rebaseStoredDefaultTuplePreference();
  if (currentDraft.lastByVendor[from].modelSelectionPending) return false;
  if (currentDraft.vendor !== from || currentDraft.lastByVendor[from].model !== tuple.model) return false;
  const previous = currentDraft.lastByVendor[tuple.vendor];
  const chosen = currentDraft.modelChosenByVendor[from] === true;
  currentDraft = {
    ...currentDraft,
    vendor: tuple.vendor,
    ...(!currentDraft.remoteModelChoice ? { localBuiltinVendor: tuple.vendor } : {}),
    lastByVendor: {
      ...currentDraft.lastByVendor,
      [tuple.vendor]: {
        ...previous,
        model: tuple.model,
        providerId: tuple.providerId,
        ...(tuple.effort ? { effort: tuple.effort } : {}),
      },
    },
    ...(chosen ? { modelChosenByVendor: { ...currentDraft.modelChosenByVendor, [tuple.vendor]: true } } : {}),
  };
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
  return true;
}

export function markDefaultTupleCustomized(selectionCustomized = true): void {
  rebaseStoredDefaultTuplePreference();
  if (
    currentDraft.defaultTupleCustomized &&
    (!selectionCustomized || currentDraft.defaultTupleSelectionCustomized)
  ) {
    return;
  }
  currentDraft = {
    ...currentDraft,
    defaultTupleCustomized: true,
    defaultTupleSelectionCustomized:
      currentDraft.defaultTupleSelectionCustomized || selectionCustomized,
  };
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
}

export function clearDefaultTupleTuningCustomization(args: {
  modelId: string;
  hasExternalOverrides: boolean;
}): void {
  rebaseStoredDefaultTuplePreference();
  const nextEffortByModel = { ...currentDraft.effortByModel };
  const nextFastModeByModel = { ...currentDraft.fastModeByModel };
  const hadEffortOverride = args.modelId in nextEffortByModel;
  const hadFastOverride = args.modelId in nextFastModeByModel;
  delete nextEffortByModel[args.modelId];
  delete nextFastModeByModel[args.modelId];

  const hasSelectionOverride =
    currentDraft.defaultTupleSelectionCustomized ||
    Object.values(currentDraft.modelChosenByVendor).some(Boolean);
  const hasRemainingDraftTuning =
    Object.keys(nextEffortByModel).length > 0 || Object.keys(nextFastModeByModel).length > 0;
  const shouldUnlock =
    currentDraft.defaultTupleCustomized &&
    !hasSelectionOverride &&
    !hasRemainingDraftTuning &&
    !args.hasExternalOverrides;
  if (!hadEffortOverride && !hadFastOverride && !shouldUnlock) return;

  currentDraft = {
    ...currentDraft,
    effortByModel: nextEffortByModel,
    fastModeByModel: nextFastModeByModel,
    ...(shouldUnlock ? { defaultTupleCustomized: false } : {}),
  };
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
}

function patchVendorPrefsInternal(
  vendor: MakerVendor,
  patch: Partial<VendorPrefs>,
  opts: { markModelChoice: boolean; selectVendor?: boolean },
): void {
  rebaseStoredDefaultTuplePreference();
  const marksSelection = opts.markModelChoice && ('model' in patch || 'providerId' in patch);
  const marksDefaultTuple = marksSelection || (opts.markModelChoice && 'effort' in patch);
  const modelChosen = { ...currentDraft.modelChosenByVendor };
  const nextPatch = { ...patch };
  delete nextPatch.permissionModeCustomized;
  const explicitPermissionMode =
    opts.markModelChoice && typeof nextPatch.permissionMode === 'string' && isSharedPermissionMode(nextPatch.permissionMode)
      ? (nextPatch.permissionMode as PermissionMode)
      : null;
  if (explicitPermissionMode) {
    nextPatch.permissionModeCustomized = true;
  }
  if (typeof nextPatch.model === 'string' && nextPatch.model.length > 0) {
    if (opts.markModelChoice) {
      modelChosen[vendor] = true;
    }
  }
  if (!opts.markModelChoice && modelChosen[vendor] === true) {
    const savedModel = currentDraft.lastByVendor[vendor].model;
    const incomingModel =
      typeof nextPatch.model === 'string' && nextPatch.model.length > 0
        ? nextPatch.model
        : savedModel;
    delete nextPatch.model;
    delete nextPatch.providerId;
    if (incomingModel !== savedModel) {
      delete nextPatch.effort;
    }
  }
  const nextLastByVendor: Record<MakerVendor, VendorPrefs> = {
    ...currentDraft.lastByVendor,
    [vendor]: { ...currentDraft.lastByVendor[vendor], ...nextPatch },
  };
  if (marksSelection) delete nextLastByVendor[vendor].modelSelectionPending;
  if (marksSelection) unpersistedProviderDeletions.delete(vendor);
  if (explicitPermissionMode) {
    for (const slot of ALL_BUILTIN_VENDORS) {
      nextLastByVendor[slot] = {
        ...nextLastByVendor[slot],
        permissionMode: resolveBuiltinVendorPermissionMode(slot, explicitPermissionMode),
        permissionModeCustomized: true,
      };
    }
  }
  const clearsRemoteExclusiveOverlays = opts.selectVendor === true && opts.markModelChoice;
  const isLocalTaskDraft = !currentDraft.deviceLinkDeviceId && !currentDraft.remoteHostId;
  const nextPluginEngine = clearsRemoteExclusiveOverlays
    ? null
    : explicitPermissionMode
      ? syncPluginEnginePermission(currentDraft.pluginEngine, explicitPermissionMode)
      : currentDraft.pluginEngine;
  const updatesLocalBuiltinVendor =
    opts.selectVendor === true ||
    (opts.markModelChoice &&
      !currentDraft.remoteModelChoice &&
      !currentDraft.agentDeviceId &&
      !currentDraft.deviceLinkDeviceId &&
      vendor === currentDraft.vendor);
  const nextDraft: NewMakerDraft = {
    ...currentDraft,
    vendor: opts.selectVendor ? vendorAfterRemotePreferenceWrite(activeDataOwnerId, vendor, currentDraft.vendor) : currentDraft.vendor,
    ...(updatesLocalBuiltinVendor ? { localBuiltinVendor: normalizeLocalBuiltinVendor(vendor) } : {}),
    defaultTupleCustomized: currentDraft.defaultTupleCustomized || marksDefaultTuple,
    defaultTupleSelectionCustomized:
      currentDraft.defaultTupleSelectionCustomized || marksSelection,
    modelChosenByVendor: modelChosen,
    ...(explicitPermissionMode ? { permissionMode: explicitPermissionMode } : {}),
    lastByVendor: nextLastByVendor,
    pluginEngine: nextPluginEngine,
    ...(clearsRemoteExclusiveOverlays
      ? {
          pluginEngineSourcePinned: false,
          pluginModel: null,
          ...(isLocalTaskDraft ? { agentDeviceId: null, agentDeviceName: null } : {}),
        }
      : {}),
  };
  if (clearsRemoteExclusiveOverlays) delete nextDraft.remoteModelChoice;
  currentDraft = nextDraft;
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
  const clonedPatch = structuredClone(patch);
  const clonedOpts = { ...opts };
  recordHostDefaultsImportAction(() => patchVendorPrefsInternal(vendor, clonedPatch, clonedOpts));
}

export function patchVendorPrefs(
  vendor: MakerVendor,
  patch: Partial<VendorPrefs>,
  options?: { selectVendor?: boolean },
): void {
  patchVendorPrefsInternal(vendor, patch, { markModelChoice: true, selectVendor: options?.selectVendor });
}

export function patchVendorPrefsPreservingModelChoice(
  vendor: MakerVendor,
  patch: Partial<VendorPrefs>,
): void {
  patchVendorPrefsInternal(vendor, patch, { markModelChoice: false });
}

export function patchVendorPrefsFromTaskModelSwitch(
  vendor: MakerVendor,
  patch: Pick<VendorPrefs, 'model' | 'providerId'> & { effort?: Effort },
  taskProviderId: string | null,
  resolveDraftProviderId?: (prefs: VendorPrefs) => string | null,
): boolean {
  rebaseStoredDefaultTuplePreference();
  const saved = currentDraft.lastByVendor[vendor];
  if (taskProviderId) {
    const draftProviderId = resolveDraftProviderId?.(saved) ?? saved.providerId ?? null;
    if (draftProviderId !== taskProviderId) return false;
  }
  patchVendorPrefs(vendor, {
    ...patch,
    providerId: saved.providerId ? (taskProviderId ?? patch.providerId ?? saved.providerId) : null,
  });
  return true;
}

export function patchCurrentVendorPrefs(patch: Partial<VendorPrefs>): void {
  patchVendorPrefs(currentDraft.vendor, patch);
}

export function getEffortForModel(modelId: string | null | undefined): Effort | undefined {
  if (!modelId) return undefined;
  return currentDraft.effortByModel[modelId];
}

export function setEffortForModel(modelId: string, effort: Effort): void {
  if (!modelId) return;
  rebaseStoredDefaultTuplePreference();
  if (currentDraft.effortByModel[modelId] === effort) return;
  currentDraft = {
    ...currentDraft,
    effortByModel: {
      ...currentDraft.effortByModel,
      [modelId]: effort,
    },
  };
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
  recordHostDefaultsImportAction(() => setEffortForModel(modelId, effort));
}

export function getFastModeForModel(modelId: string | null | undefined): boolean | 'ultrafast' {
  if (!modelId) return false;
  return (currentDraft.fastModeByModel[modelId] ?? false);
}

export function setFastModeForModel(modelId: string, enabled: boolean | 'ultrafast'): void {
  if (!modelId) return;
  rebaseStoredDefaultTuplePreference();
  currentDraft = {
    ...currentDraft,
    fastModeByModel: {
      ...currentDraft.fastModeByModel,
      [modelId]: enabled,
    },
  };
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
  recordHostDefaultsImportAction(() => setFastModeForModel(modelId, enabled));
}

export function clearDraft(): void {
  skipNextDraftMoveOnStorageKeyChange = false;
  currentDraft = makeDefault();
  scheduleWrite({
    preserveStoredWorktreePreference: false,
    preserveStoredDefaultTuplePreference: false,
    persistTeam: true,
  });
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function subscribeDraft(listener: () => void): () => void {
  return subscribe(listener);
}

export function useNewMakerDraft(): NewMakerDraft {
  return useSyncExternalStore(subscribe, getDraft, getDraft);
}

export function getCurrentVendorPrefs(): VendorPrefs {
  return currentDraft.lastByVendor[currentDraft.vendor];
}

export function getPersistedVendorModel(vendor: MakerVendor): string {
  if (typeof window === 'undefined') return '';
  try {
    const raw = window.localStorage.getItem(storageKey());
    if (!raw) return '';
    const parsed = parseStoredDraftRecord(raw) as Partial<NewMakerDraft> | undefined;
    if (parsed?.modelChosenByVendor?.[vendor] !== true) return '';
    const model = parsed?.lastByVendor?.[vendor]?.model;
    if (parsed?.lastByVendor?.[vendor]?.modelSelectionPending) return '';
    return typeof model === 'string' ? model : '';
  } catch {
    return '';
  }
}

export function __resetForTest(): void {
  unpersistedProviderDeletions.clear();
  resetRemoteDraftEngineFollow();
  pendingLocalPluginEngineNavigation = false;
  skipNextDraftMoveOnStorageKeyChange = false;
  currentDraft = makeDefault();
  activeDataOwnerId = null;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(STORAGE_KEY);
      window.localStorage.removeItem(TEAM_STORAGE_KEY);
    } catch {
    }
  }
  emit();
}

export function __reloadForTest(): void {
  unpersistedProviderDeletions.clear();
  resetRemoteDraftEngineFollow();
  pendingLocalPluginEngineNavigation = false;
  skipNextDraftMoveOnStorageKeyChange = false;
  activeDataOwnerId = null;
  preferenceSyncFallback = null;
  listeners.clear();
  currentDraft = loadFromStorage();
}

export const __STORAGE_KEY = STORAGE_KEY;
