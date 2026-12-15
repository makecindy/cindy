export const PRE_RUN_HOOK_SKIP_EXIT_CODE = 2;

export const PRE_RUN_HOOK_UTILITY_SERVICE_NAME = 'cindy-schedule-hook';

export function parseCindyNodeScriptPath(command: string): string | undefined {
  return /^cindy-node-script\s+"([^"\r\n]+)"\s*$/.exec(command.trim())?.[1];
}
