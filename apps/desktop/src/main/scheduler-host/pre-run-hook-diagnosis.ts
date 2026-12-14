import type { PreRunHookMissingPlugin, PreRunHookRunResult } from '@cindy/maker-scheduler';

import { hookScriptName } from './hookCommandCore.js';

export type DiagnosePreRunHookFailure = (
  command: string,
) => Promise<PreRunHookMissingPlugin | undefined>;

export async function withPreRunHookDiagnosis(
  hook: PreRunHookRunResult,
  command: string,
  diagnose: DiagnosePreRunHookFailure | undefined,
): Promise<PreRunHookRunResult> {
  if (hook.decision !== 'block' || hook.aborted || hook.status === 'aborted') return hook;
  const script = hookScriptName(command);
  const code = hook.timedOut ? 'ETIMEDOUT' :
    /\bHTTP [45]\d{2}\b/i.exec(hook.stderr)?.[0].toUpperCase() ??
    /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOENT|EACCES|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|SyntaxError|TypeError|ReferenceError)\b/.exec(hook.stderr)?.[0] ??
    (hook.exitCode != null ? 'exit ' + hook.exitCode : undefined);
  hook = { ...hook, precheckContext: { script, code } };
  if (!diagnose) return hook;
  try {
    const missingPlugin = await diagnose(command);
    return missingPlugin ? { ...hook, missingPlugin } : hook;
  } catch {
    return hook;
  }
}
