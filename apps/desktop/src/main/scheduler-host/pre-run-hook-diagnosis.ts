import type { PreRunHookMissingPlugin, PreRunHookRunResult } from '@cindy/maker-scheduler';

export type DiagnosePreRunHookFailure = (
  command: string,
) => Promise<PreRunHookMissingPlugin | undefined>;

export async function withPreRunHookDiagnosis(
  hook: PreRunHookRunResult,
  command: string,
  diagnose: DiagnosePreRunHookFailure | undefined,
): Promise<PreRunHookRunResult> {
  if (hook.decision !== 'block' || hook.aborted || hook.status === 'aborted' || !diagnose) return hook;
  try {
    const missingPlugin = await diagnose(command);
    return missingPlugin ? { ...hook, missingPlugin } : hook;
  } catch {
    return hook;
  }
}
