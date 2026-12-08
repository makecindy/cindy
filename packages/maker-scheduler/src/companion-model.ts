import type { Schedule } from './types.js';

export function scheduledCompanionModelWarning(
  target: { source?: string | null; agentKind?: string | null; status?: string | null } | null | undefined,
  selection: Pick<Schedule, 'executionMode' | 'modelAgentKind' | 'model' | 'providerId' | 'effort'>,
): string | undefined {
  if (target?.source === 'bot' && target.agentKind === 'acp' && target.status === 'active'
    && selection.executionMode !== 'script'
    && (selection.modelAgentKind || selection.model?.trim() || selection.providerId?.trim() || selection.effort)) {
    return '插件引擎伙伴不支持自动任务临时指定其他模型。请清除自动化的模型覆盖，沿用伙伴当前模型。';
  }
}
