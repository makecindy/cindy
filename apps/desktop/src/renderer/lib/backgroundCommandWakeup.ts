import { isRemoteExecBackgroundWakeupClientId, UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';

const SINGLE_EXIT_RE =
  /^Background command ([\w-]+) (?:timed out\. Call BashOutput with bash_id="\1" to read the partial output|(?:completed \(exit code -?\d+\)|exited \(status unknown\)|failed to start)\. Call BashOutput with bash_id="\1" to read the remaining output) and continue the task\.$/;
const BATCH_EXIT_RE =
  /^Background commands completed:\n((?:- [\w-]+ \((?:exit code -?\d+|timed out|failed to run|status unknown)\)\n)+)Call BashOutput for each bash_id to read the remaining output and continue the task\.$/;

export function readSucceededBackgroundCommandIds(clientId: string, content: unknown): string | undefined {
  if (!isRemoteExecBackgroundWakeupClientId(clientId)) return undefined;
  if (typeof content !== 'string' || !content.startsWith(UI_ACTION_TRIGGER_PREFIX)) return undefined;
  const text = content.slice(UI_ACTION_TRIGGER_PREFIX.length);
  const single = SINGLE_EXIT_RE.exec(text);
  if (single) return text.includes(' completed (exit code 0). ') ? single[1] : undefined;
  const batch = BATCH_EXIT_RE.exec(text);
  if (!batch) return undefined;
  const jobs = Array.from(batch[1].matchAll(/^- ([\w-]+) \((.+)\)$/gm), ([, id, outcome]) => ({ id, outcome }));
  if (new Set(jobs.map(({ id }) => id)).size !== jobs.length) return undefined;
  return jobs.filter(({ outcome }) => outcome === 'exit code 0').map(({ id }) => id).join(' ') || undefined;
}
