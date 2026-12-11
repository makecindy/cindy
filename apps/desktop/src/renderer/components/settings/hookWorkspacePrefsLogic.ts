import type { HookPrefsPatch, HookWorkspacePrefs } from '../../../shared/hookControlIpc';

export const BUILTIN_AGENT_KINDS = ['claude-code', 'codex', 'pi'] as const;
export type BuiltinKnownAgent = (typeof BUILTIN_AGENT_KINDS)[number];
export const AGENT_KINDS = ['claude-code', 'codex', 'pi', 'acp'] as const;
export type KnownAgent = (typeof AGENT_KINDS)[number];

export function isBuiltinKnownAgent(value: string | null): value is BuiltinKnownAgent {
  return value !== null && (BUILTIN_AGENT_KINDS as readonly string[]).includes(value);
}

export function isKnownAgent(value: string | null): value is KnownAgent {
  return value !== null && (AGENT_KINDS as readonly string[]).includes(value);
}

export interface PrefsAgentCaps {
  models: Array<{ id: string; efforts: readonly string[]; defaultEffort: string | null }>;
  permissionModes: Array<{ id: string }>;
}

export function patchForModelChange(
  agentKind: string,
  modelId: string | null,
  current: Pick<HookWorkspacePrefs, 'effort'>,
  caps: PrefsAgentCaps | null,
): HookPrefsPatch {
  if (modelId === null) return { model: null, effort: null };
  const entry = caps?.models.find((m) => m.id === modelId);
  const effortCompatible =
    current.effort === null || (entry?.efforts.includes(current.effort) ?? false);
  return {
    model: modelId,
    agentKind,
    ...(effortCompatible ? {} : { effort: entry?.defaultEffort ?? null }),
  };
}

export interface ImDefaultsLike {
  agentKind: string;
  agents: Partial<Record<string, {
    model: string;
    effort: string;
    providerId?: string | null;
    agentDeviceId?: string | null;
  }>>;
}

export interface EffectiveField {
  id: string | null;
  isDefault: boolean;
  defaultId: string | null;
}

export interface EffectiveRow {
  agentKind: EffectiveField;
  model: EffectiveField;
  effort: EffectiveField;
  permissionMode: EffectiveField;
}

export const HOOK_DEFAULT_PERMISSION_MODE = 'bypassPermissions';

export function resolveEffectivePermissionMode(
  explicit: string | null,
  caps: PrefsAgentCaps | null,
): string {
  if (explicit === null) return HOOK_DEFAULT_PERMISSION_MODE;
  if (caps === null) return explicit;
  if (caps.permissionModes.some((pm) => pm.id === explicit)) return explicit;
  return caps.permissionModes[0]?.id ?? HOOK_DEFAULT_PERMISSION_MODE;
}

export function resolveEffectiveRow(
  prefs: Pick<HookWorkspacePrefs, 'agentKind' | 'model' | 'effort' | 'permissionMode'>,
  imDefaults: ImDefaultsLike | null,
  capsFor: (agentKind: string) => PrefsAgentCaps | null,
): EffectiveRow {
  const defaultAgent = imDefaults?.agentKind ?? 'claude-code';
  const explicitAgent = isKnownAgent(prefs.agentKind) ? prefs.agentKind : null;
  const effAgent = explicitAgent ?? defaultAgent;
  const caps = capsFor(effAgent);
  const draft = imDefaults?.agents[effAgent];

  const draftModel = draft?.model ?? null;
  const defaultModel =
    effAgent === 'acp'
      ? draftModel
      : draftModel !== null && (caps?.models.some((m) => m.id === draftModel) ?? false)
        ? draftModel
        : (caps?.models[0]?.id ?? draftModel);
  const effModel = prefs.model ?? defaultModel;

  const entry = effModel !== null ? (caps?.models.find((m) => m.id === effModel) ?? null) : null;
  let defaultEffort: string | null = null;
  if (entry !== null && entry.efforts.length > 0) {
    const draftEffort = draft?.effort ?? null;
    defaultEffort =
      draftEffort !== null && entry.efforts.includes(draftEffort)
        ? draftEffort
        : (entry.defaultEffort ?? entry.efforts[0]);
  }

  const effortValid =
    prefs.effort === null || entry === null || entry.efforts.includes(prefs.effort);

  return {
    agentKind: { id: effAgent, isDefault: explicitAgent === null, defaultId: defaultAgent },
    model: { id: effModel, isDefault: prefs.model === null, defaultId: defaultModel },
    effort: {
      id: effortValid ? (prefs.effort ?? defaultEffort) : defaultEffort,
      isDefault: prefs.effort === null,
      defaultId: defaultEffort,
    },
    permissionMode: {
      id: resolveEffectivePermissionMode(prefs.permissionMode, caps),
      isDefault: prefs.permissionMode === null,
      defaultId: HOOK_DEFAULT_PERMISSION_MODE,
    },
  };
}
