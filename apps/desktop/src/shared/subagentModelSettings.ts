export interface SubagentModelSettings {
  claudeCode: string | null;
  claudeCodeProviderId: string | null;
  codexSmartSubagentRouting: boolean;
}

export const CODEX_SUBAGENT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const;

export type SubagentModelSettingsPatch = Partial<SubagentModelSettings>;

export interface SubagentModelSettingsState extends SubagentModelSettings {
  isCustomized: boolean;
  customizedKeys: string[];
  defaults: SubagentModelSettings;
}

export type SubagentModelSettingsWriteResult = SubagentModelSettingsState & {
  codexRestartDeferred: boolean;
};

export const SUBAGENT_MODEL_SETTINGS_DEFAULTS: SubagentModelSettings = {
  claudeCode: null,
  claudeCodeProviderId: null,
  codexSmartSubagentRouting: false,
};

export const CLAUDE_SUBAGENT_MODEL_KEYS = [
  'claudeCode',
  'claudeCodeProviderId',
] as const satisfies readonly (keyof SubagentModelSettings)[];

export const CODEX_SUBAGENT_MODEL_KEYS = [
  'codexSmartSubagentRouting',
] as const satisfies readonly (keyof SubagentModelSettings)[];

export const SUBAGENT_MODEL_CARD_KEYS = [
  ...CLAUDE_SUBAGENT_MODEL_KEYS,
  ...CODEX_SUBAGENT_MODEL_KEYS,
] as const satisfies readonly (keyof SubagentModelSettings)[];

export const CODEX_SPAWN_AFFECTING_KEYS = [
  'codexSmartSubagentRouting',
] as const satisfies readonly (keyof SubagentModelSettings)[];

export function codexSpawnConfigChanged(
  a: SubagentModelSettings,
  b: SubagentModelSettings,
): boolean {
  return CODEX_SPAWN_AFFECTING_KEYS.some((key) => a[key] !== b[key]);
}

export const MAX_SUBAGENT_MODEL_ID_LENGTH = 256;

function containsControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

export function normalizeSubagentModelId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_SUBAGENT_MODEL_ID_LENGTH) return null;
  if (containsControlCharacter(trimmed)) return null;
  return trimmed;
}

export function reconcileSubagentModelSettingsPatch(
  patch: SubagentModelSettingsPatch,
  current: SubagentModelSettings,
): SubagentModelSettingsPatch {
  const next = { ...patch };
  const clearOrphan = () => {
    const modelKey = 'claudeCode' as const;
    const providerKey = 'claudeCodeProviderId' as const;
    const effectiveModel = next[modelKey] !== undefined ? next[modelKey] : current[modelKey];
    if (effectiveModel !== null) return;
    const effectiveProvider =
      next[providerKey] !== undefined ? next[providerKey] : current[providerKey];
    if (effectiveProvider !== null || next[providerKey] !== undefined) {
      next[providerKey] = null;
    }
  };
  clearOrphan();
  return next;
}

export function isValidSubagentModelIdInput(value: unknown): value is string | null {
  if (value === null) return true;
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return true;
  return trimmed.length <= MAX_SUBAGENT_MODEL_ID_LENGTH && !containsControlCharacter(trimmed);
}
