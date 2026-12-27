import type { ToolLoopErrorDetails } from '@cindy/maker-core';
import { parseToolLoopErrorDetails } from '@cindy/maker-shared/tool-loop-error';
import type { TFunction } from 'i18next';

const TOOL_LOOP_I18N_KEYS: Record<ToolLoopErrorDetails['kind'], string> = {
  consecutive: 'logic.errors.toolUseLoopDetectedConsecutiveWithCount',
  pingpong: 'logic.errors.toolUseLoopDetectedPingPongWithCount',
  rotation: 'logic.errors.toolUseLoopDetectedRotationWithCount',
  contract: 'logic.errors.toolUseLoopDetectedWithCount',
};

export function getToolLoopI18nKey(toolLoop?: ToolLoopErrorDetails | null): string | undefined {
  return toolLoop?.count ? TOOL_LOOP_I18N_KEYS[toolLoop.kind] : undefined;
}

export function getToolLoopFailureDetails(
  toolLoop: ToolLoopErrorDetails | null | undefined,
  t: TFunction,
): string | undefined {
  const invalidArgs = parseToolLoopErrorDetails(toolLoop)?.invalidArgs;
  if (!invalidArgs) return undefined;
  const lines = [
    t('logic.errors.toolUseLoopDetectedDetailTool', { tool: invalidArgs.toolName }),
    t('logic.errors.toolUseLoopDetectedDetailCode', { code: invalidArgs.errorCode }),
  ];
  if (invalidArgs.missing?.length) {
    lines.push(t('logic.errors.toolUseLoopDetectedDetailMissing', { keys: invalidArgs.missing.join(', ') }));
  }
  return lines.join('\n');
}
