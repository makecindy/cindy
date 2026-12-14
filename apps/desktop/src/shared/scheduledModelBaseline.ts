import { isPluginEngineProviderIdShape } from './subscriptionAccounts';
import type { MakerEngineKindWire } from './agentKindConversion';

export const SCHEDULED_BASELINE_PERMISSION_MODES = [
  'ask', 'default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions',
] as const;
export type ScheduledBaselinePermissionMode = (typeof SCHEDULED_BASELINE_PERMISSION_MODES)[number];

export function isScheduledBaselinePermissionMode(value: unknown): value is ScheduledBaselinePermissionMode {
  return typeof value === 'string' && (SCHEDULED_BASELINE_PERMISSION_MODES as readonly string[]).includes(value);
}

export interface ScheduledModelBaseline {
  scopeId: string;
  pendingBotProfileVersion?: number;
  modelGroupId?: string;
  agentKind: MakerEngineKindWire;
  agentDeviceId?: string | null;
  model: string;
  providerId: string | null;
  accountId?: string | null;
  priorTaskAccounts?: Record<string, string | null>;
  effort: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent' | null;
  fastMode: boolean | 'ultrafast';
  thinking?: boolean;
  permissionMode?: ScheduledBaselinePermissionMode;
}

const SCHEDULED_BASELINE_MODEL_GROUP_ID_MAX = 256;

export function normalizeScheduledBaselineModelGroupId(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > SCHEDULED_BASELINE_MODEL_GROUP_ID_MAX) return null;
  return trimmed;
}

export function scheduledBaselineModelGroupId(raw: string | null | undefined): string | null {
  const baseline = parseScheduledModelBaseline(raw);
  if (!baseline || baseline.pendingBotProfileVersion || !baseline.modelGroupId) return null;
  return baseline.modelGroupId;
}

function parsePriorTaskAccounts(value: unknown): Record<string, string | null> | null | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const result: Record<string, string | null> = {};
  for (const [providerId, accountId] of Object.entries(value)) {
    if (!providerId || providerId === '__proto__' || providerId === 'constructor' || providerId === 'prototype') {
      return null;
    }
    if (accountId !== null && (typeof accountId !== 'string' || !accountId)) return null;
    result[providerId] = accountId;
  }
  return result;
}

export function parseScheduledModelBaseline(value: unknown): ScheduledModelBaseline | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    const parsed = JSON.parse(value) as Omit<ScheduledModelBaseline, 'effort'> & {
      effort: ScheduledModelBaseline['effort'] | '';
    };
    const effort = parsed?.effort === '' ? null : parsed?.effort;
    const priorTaskAccounts = parsePriorTaskAccounts(parsed?.priorTaskAccounts);
    const modelGroupId = normalizeScheduledBaselineModelGroupId(parsed?.modelGroupId);
    if (!parsed || typeof parsed.scopeId !== 'string' ||
      modelGroupId === null ||
      !['claude-code', 'codex', 'pi', 'acp'].includes(parsed.agentKind) ||
      (parsed.agentDeviceId !== undefined && parsed.agentDeviceId !== null && typeof parsed.agentDeviceId !== 'string') ||
      typeof parsed.model !== 'string' || !parsed.model ||
      (parsed.providerId !== null && typeof parsed.providerId !== 'string') ||
      (parsed.accountId !== undefined && parsed.accountId !== null && typeof parsed.accountId !== 'string') ||
      priorTaskAccounts === null ||
      (parsed.agentKind === 'acp' && (!parsed.providerId || !parsed.providerId.startsWith('acp-plugin:') || parsed.providerId.length <= 'acp-plugin:'.length)) ||
      (effort !== null && !['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].includes(effort)) ||
      (typeof parsed.fastMode !== 'boolean' && parsed.fastMode !== 'ultrafast') ||
      (parsed.thinking !== undefined && typeof parsed.thinking !== 'boolean') ||
      (parsed.permissionMode !== undefined && !isScheduledBaselinePermissionMode(parsed.permissionMode))) return null;
    const agentKind = parsed.agentKind === 'claude-code' && isPluginEngineProviderIdShape(parsed.providerId)
      ? 'acp' : parsed.agentKind;
    return {
      ...parsed,
      ...(modelGroupId !== undefined ? { modelGroupId } : {}),
      ...(priorTaskAccounts !== undefined ? { priorTaskAccounts } : {}),
      agentKind,
      effort,
      fastMode: agentKind === 'acp' ? false : parsed.fastMode,
    };
  } catch {
    return null;
  }
}
