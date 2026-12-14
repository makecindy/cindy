import { isPluginEngineProviderIdShape } from './subscriptionAccounts';
import type { MakerEngineKindWire } from './agentKindConversion';

export const SCHEDULED_BASELINE_PERMISSION_MODES = [
  'ask', 'default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions',
] as const;
export type ScheduledBaselinePermissionMode = (typeof SCHEDULED_BASELINE_PERMISSION_MODES)[number];

export interface ScheduledModelBaseline {
  scopeId: string;
  pendingBotProfileVersion?: number;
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

export function createScheduledModelBaselineParser(
  isPluginProvider: typeof isPluginEngineProviderIdShape,
  permissionModes: typeof SCHEDULED_BASELINE_PERMISSION_MODES,
) {
  function isScheduledBaselinePermissionMode(value: unknown): value is ScheduledBaselinePermissionMode {
    return typeof value === 'string' && (permissionModes as readonly string[]).includes(value);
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

  function parseScheduledModelBaseline(value: unknown): ScheduledModelBaseline | null {
    if (typeof value !== 'string' || !value) return null;
    try {
      const parsed = JSON.parse(value) as Omit<ScheduledModelBaseline, 'effort'> & {
        effort: ScheduledModelBaseline['effort'] | '';
      };
      const effort = parsed?.effort === '' ? null : parsed?.effort;
      const priorTaskAccounts = parsePriorTaskAccounts(parsed?.priorTaskAccounts);
      if (!parsed || typeof parsed.scopeId !== 'string' ||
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
      const agentKind = parsed.agentKind === 'claude-code' && isPluginProvider(parsed.providerId)
        ? 'acp' : parsed.agentKind;
      return {
        ...parsed,
        ...(priorTaskAccounts !== undefined ? { priorTaskAccounts } : {}),
        agentKind,
        effort,
        fastMode: agentKind === 'acp' ? false : parsed.fastMode,
      };
    } catch {
      return null;
    }
  }

  return { isScheduledBaselinePermissionMode, parseScheduledModelBaseline };
}

export const { isScheduledBaselinePermissionMode, parseScheduledModelBaseline } =
  createScheduledModelBaselineParser(isPluginEngineProviderIdShape, SCHEDULED_BASELINE_PERMISSION_MODES);
