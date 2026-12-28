import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  DEFAULT_ORCA_WORKER_AGENT,
  DEFAULT_ORCA_WORKER_EFFORT,
  DEFAULT_ORCA_WORKER_MODELS,
  DEFAULT_ORCA_WORKER_PERMISSION_MODE,
  parseOrcaPermissionMode,
  type OrcaWorkerAgentKind,
  type OrcaWorkerPermissionMode,
} from '@cindy/maker-shared/orca-team';

const STORAGE_KEY_PREFIX = 'cindy:orcaWorkerCreationPrefs:v1';
const AGENTS: readonly OrcaWorkerAgentKind[] = ['codex', 'claude-code', 'pi'];

export interface OrcaWorkerAgentPrefs {
  model: string;
  effort: string;
  fast: boolean | 'ultrafast';
  providerId?: string | null;
}

export interface OrcaWorkerBuiltInModelSelection {
  agent: OrcaWorkerAgentKind;
  agentDeviceId: string | null;
  model: { id: string; providerId: string | null; effort: string | null; fast: boolean | 'ultrafast' };
  modelGroup?: string;
}

export interface OrcaWorkerPluginEngineSelection {
  agent: 'acp';
  agentDeviceId: string | null;
  model: { id: string; providerId: string; effort: string | null; fast: boolean | 'ultrafast' };
  modelGroup?: string;
}

export interface OrcaWorkerModelGroupSelection {
  kind: 'model-group';
  modelGroup: string;
}

export type OrcaWorkerModelSelection =
  | OrcaWorkerBuiltInModelSelection
  | OrcaWorkerPluginEngineSelection
  | OrcaWorkerModelGroupSelection;

export function isMobileWorkerPluginEngineSelection(
  selection: OrcaWorkerModelSelection | null | undefined,
): selection is OrcaWorkerPluginEngineSelection {
  return !!selection && 'agent' in selection && selection.agent === 'acp';
}

export function isMobileWorkerModelGroupSelection(
  selection: OrcaWorkerModelSelection | null | undefined,
): selection is OrcaWorkerModelGroupSelection {
  return !!selection && 'kind' in selection && selection.kind === 'model-group';
}

export function isMobileWorkerBuiltInSelection(
  selection: OrcaWorkerModelSelection | null | undefined,
): selection is OrcaWorkerBuiltInModelSelection {
  return !!selection && 'agent' in selection && selection.agent !== 'acp';
}

export interface OrcaWorkerCreationPrefs {
  modelSelectionByHost?: Record<string, OrcaWorkerModelSelection>;
  lastAgent: OrcaWorkerAgentKind;
  agents: Record<OrcaWorkerAgentKind, OrcaWorkerAgentPrefs>;
  workerPermissionMode: OrcaWorkerPermissionMode;
}

export function defaultOrcaWorkerCreationPrefs(): OrcaWorkerCreationPrefs {
  return {
    lastAgent: DEFAULT_ORCA_WORKER_AGENT,
    agents: {
      codex: { model: DEFAULT_ORCA_WORKER_MODELS.codex, effort: DEFAULT_ORCA_WORKER_EFFORT, fast: false },
      'claude-code': { model: DEFAULT_ORCA_WORKER_MODELS['claude-code'], effort: DEFAULT_ORCA_WORKER_EFFORT, fast: false },
      pi: { model: DEFAULT_ORCA_WORKER_MODELS.pi, effort: DEFAULT_ORCA_WORKER_EFFORT, fast: false },
    },
    workerPermissionMode: DEFAULT_ORCA_WORKER_PERMISSION_MODE,
  };
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function sanitizeOrcaWorkerCreationPrefs(value: unknown): OrcaWorkerCreationPrefs {
  const defaults = defaultOrcaWorkerCreationPrefs();
  const raw = record(value);
  if (!raw) return defaults;
  const agents = record(raw.agents);
  const agentPrefs = (agent: OrcaWorkerAgentKind): OrcaWorkerAgentPrefs => {
    const item = record(agents?.[agent]);
    const fallback = defaults.agents[agent];
    return {
      model: typeof item?.model === 'string' && item.model.trim() ? item.model.trim() : fallback.model,
      effort: typeof item?.effort === 'string' && item.effort.trim() ? item.effort.trim() : fallback.effort,
      fast: (item?.fast === 'ultrafast' ? 'ultrafast' : item?.fast === true),
    };
  };
  const selections = record(raw.modelSelectionByHost);
  const modelSelectionByHost = Object.fromEntries(Object.entries(selections ?? {}).flatMap<[string, OrcaWorkerModelSelection]>(([host, value]) => {
    const item = record(value);
    if (!item) return [];
    if (item.kind === 'model-group') {
      if (typeof item.modelGroup !== 'string' || !item.modelGroup.trim()) return [];
      return [[host, { kind: 'model-group' as const, modelGroup: item.modelGroup.trim() }]];
    }
    const model = record(item.model);
    if (!model
      || (item.agentDeviceId !== null && (typeof item.agentDeviceId !== 'string' || !item.agentDeviceId.trim()))
      || typeof model.id !== 'string' || !model.id.trim()
      || (model.effort !== null && typeof model.effort !== 'string')
      || (item.modelGroup !== undefined && (typeof item.modelGroup !== 'string' || !item.modelGroup.trim()))) return [];
    const modelGroup = typeof item.modelGroup === 'string' && item.modelGroup.trim() ? item.modelGroup.trim() : undefined;
    if (item.agent === 'acp') {
      if (typeof model.providerId !== 'string' || !model.providerId.trim()) return [];
      return [[host, {
        agent: 'acp' as const,
        agentDeviceId: item.agentDeviceId,
        model: { id: model.id, providerId: model.providerId, effort: model.effort, fast: model.fast === 'ultrafast' ? 'ultrafast' as const : model.fast === true },
        ...(modelGroup ? { modelGroup } : {}),
      }]];
    }
    if (!AGENTS.includes(item.agent as OrcaWorkerAgentKind)
      || (model.providerId !== null && (typeof model.providerId !== 'string' || !model.providerId.trim()))) return [];
    return [[host, {
      agent: item.agent as OrcaWorkerAgentKind,
      agentDeviceId: item.agentDeviceId,
      model: { id: model.id, providerId: model.providerId, effort: model.effort, fast: (model.fast === 'ultrafast' ? 'ultrafast' : model.fast === true) },
      ...(modelGroup ? { modelGroup } : {}),
    }]];
  })) as Record<string, OrcaWorkerModelSelection>;
  return {
    ...(selections ? { modelSelectionByHost } : {}),
    lastAgent: AGENTS.includes(raw.lastAgent as OrcaWorkerAgentKind)
      ? raw.lastAgent as OrcaWorkerAgentKind
      : defaults.lastAgent,
    agents: { codex: agentPrefs('codex'), 'claude-code': agentPrefs('claude-code'), pi: agentPrefs('pi') },
    workerPermissionMode: parseOrcaPermissionMode(raw.workerPermissionMode) ?? defaults.workerPermissionMode,
  };
}

const memory = new Map<string, OrcaWorkerCreationPrefs>();

function storageKey(scope: string): string {
  return `${STORAGE_KEY_PREFIX}:${scope}`;
}

export async function readOrcaWorkerCreationPrefs(scope: string): Promise<OrcaWorkerCreationPrefs> {
  const cached = memory.get(scope);
  if (cached) return cached;
  let readFailed = false;
  const raw = await AsyncStorage.getItem(storageKey(scope)).catch(() => {
    readFailed = true;
    return null;
  });
  let prefs = defaultOrcaWorkerCreationPrefs();
  if (raw) {
    try {
      prefs = sanitizeOrcaWorkerCreationPrefs(JSON.parse(raw));
    } catch {
    }
  }
  const saved = memory.get(scope);
  if (saved) return saved;
  if (readFailed) return prefs;
  memory.set(scope, prefs);
  return prefs;
}

export function hasLoadedOrcaWorkerCreationPrefs(scope: string): boolean {
  return memory.has(scope);
}

export function saveOrcaWorkerCreationPrefs(scope: string, prefs: OrcaWorkerCreationPrefs): void {
  memory.set(scope, prefs);
  void AsyncStorage.setItem(storageKey(scope), JSON.stringify(prefs)).catch(() => undefined);
}

export interface OrcaWorkerSubmittedChoice {
  agent: OrcaWorkerAgentKind;
  permissionMode: OrcaWorkerPermissionMode;
  taskHostDeviceId?: string;
  selection?: OrcaWorkerModelSelection | null;
  keepBuiltInPrefs?: boolean;
  followPermissionDefault?: boolean;
  model: { id: string; effort: string | null; fast: boolean | 'ultrafast' } | null;
}

export function mergeOrcaWorkerChoice(
  previous: OrcaWorkerCreationPrefs,
  submitted: OrcaWorkerSubmittedChoice,
): OrcaWorkerCreationPrefs {
  let modelSelectionByHost = previous.modelSelectionByHost;
  if (submitted.taskHostDeviceId && submitted.selection !== undefined) {
    modelSelectionByHost = { ...modelSelectionByHost };
    if (submitted.selection) modelSelectionByHost[submitted.taskHostDeviceId] = submitted.selection;
    else delete modelSelectionByHost[submitted.taskHostDeviceId];
  }
  const nonBuiltInSelection = submitted.keepBuiltInPrefs === true
    || (!!submitted.selection && !isMobileWorkerBuiltInSelection(submitted.selection));
  return {
    ...previous,
    ...(modelSelectionByHost ? { modelSelectionByHost } : {}),
    ...(nonBuiltInSelection ? {} : { lastAgent: submitted.agent }),
    workerPermissionMode: submitted.followPermissionDefault ? previous.workerPermissionMode : submitted.permissionMode,
    agents: !nonBuiltInSelection && submitted.model
      ? {
        ...previous.agents,
        [submitted.agent]: {
          model: submitted.model.id,
          effort: submitted.model.effort ?? previous.agents[submitted.agent].effort,
          fast: submitted.model.fast,
        },
      }
      : previous.agents,
  };
}

export async function rememberOrcaWorkerChoice(
  scope: string,
  submitted: OrcaWorkerSubmittedChoice,
): Promise<OrcaWorkerCreationPrefs> {
  const previous = await readOrcaWorkerCreationPrefs(scope);
  const next = mergeOrcaWorkerChoice(previous, submitted);
  if (hasLoadedOrcaWorkerCreationPrefs(scope)) saveOrcaWorkerCreationPrefs(scope, next);
  return next;
}

export function resetOrcaWorkerCreationPrefsMemory(): void {
  memory.clear();
}
