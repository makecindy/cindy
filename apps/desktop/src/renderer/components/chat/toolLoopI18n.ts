import type { ToolLoopErrorDetails } from '@cindy/maker-core';

const TOOL_LOOP_I18N_KEYS: Record<ToolLoopErrorDetails['kind'], string> = {
  consecutive: 'logic.errors.toolUseLoopDetectedConsecutiveWithCount',
  pingpong: 'logic.errors.toolUseLoopDetectedPingPongWithCount',
  rotation: 'logic.errors.toolUseLoopDetectedRotationWithCount',
  contract: 'logic.errors.toolUseLoopDetectedWithCount',
};

export function getToolLoopI18nKey(toolLoop?: ToolLoopErrorDetails | null): string | undefined {
  return toolLoop?.count ? TOOL_LOOP_I18N_KEYS[toolLoop.kind] : undefined;
}
