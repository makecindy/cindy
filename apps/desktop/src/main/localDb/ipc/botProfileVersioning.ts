import { normalizeBotToolCapabilities, reconcileBotCapabilityList } from '../../../shared/botCapabilitySelection.js';
import { normalizeContextWindowBudget } from '../../../shared/sessionContextWindowBudget.js';
import { throwIpcError } from '../../utils/ipcValidate.js';

/** 伙伴级默认预算（`capabilities.contextWindowBudget`）按落库口径归一后的值。 */
function readBudget(capabilities: Record<string, unknown>): number | null {
  return normalizeContextWindowBudget(capabilities.contextWindowBudget);
}

/**
 * 这次保存是否真的改了伙伴级默认预算；改了才需要通知该伙伴的活任务。
 *
 * 按归一后的值比较（legal 值原样保留、非法值当未设置）：改其他能力、或写回同一个档位都
 * 不该关掉活实例。返回值直接作为运行时应用的 `{ previous, next }`。
 */
export function botContextWindowBudgetChanged(input: {
  previousCapabilities: Record<string, unknown>;
  nextCapabilities: Record<string, unknown>;
}): { previous: number | null; next: number | null } | null {
  const previous = readBudget(input.previousCapabilities);
  const next = readBudget(input.nextCapabilities);
  return previous === next ? null : { previous, next };
}

export function botProfileContentChanged(input: {
  previousCapabilities: Record<string, unknown>;
  nextCapabilities: Record<string, unknown>;
  previousIdentitySource: string;
  nextIdentitySource: string;
}): boolean {
  return (
    JSON.stringify(input.previousCapabilities) !== JSON.stringify(input.nextCapabilities) ||
    input.previousIdentitySource !== input.nextIdentitySource
  );
}

export { botProfileModelSelectionChanged, normalizeBotProfileModelChain } from '../../../shared/botModelChain.js';

export function mergeBotProfileCapabilities(input: {
  previous: Record<string, unknown>;
  capabilities?: Record<string, unknown>;
  skills?: unknown;
  hasSkills: boolean;
  capabilityBaseline?: unknown;
}): Record<string, unknown> {
  const previous = normalizeBotToolCapabilities(input.previous);
  const next = input.capabilities
    ? { ...previous, ...input.capabilities }
    : { ...previous };
  if (input.hasSkills) {
    next.skills = Array.isArray(input.skills)
      ? input.skills
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean)
          .slice(0, 100)
      : [];
  }
  if (input.capabilityBaseline !== undefined) {
    const baseline = input.capabilityBaseline;
    if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) {
      throwIpcError('INVALID_PARAMS', 'capabilityBaseline must be an object');
    }
    for (const key of ['skills', 'mcpServers', 'toolsets'] as const) {
      const before = (baseline as Record<string, unknown>)[key];
      if (before === undefined) continue;
      const local = next[key];
      const hasSelection = key === 'skills' ? input.hasSkills
        : Object.prototype.hasOwnProperty.call(input.capabilities ?? {}, key);
      if (!hasSelection || !Array.isArray(before) || !before.every((id) => typeof id === 'string')
        || !Array.isArray(local) || !local.every((id) => typeof id === 'string')) {
        throwIpcError('INVALID_PARAMS', 'capabilityBaseline requires matching string lists');
      }
      const current = input.previous[key];
      next[key] = reconcileBotCapabilityList(before, local,
        Array.isArray(current) ? current.filter((id): id is string => typeof id === 'string') : []);
    }
  }
  return normalizeBotToolCapabilities(next);
}
