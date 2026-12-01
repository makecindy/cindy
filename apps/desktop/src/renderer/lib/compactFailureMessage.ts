import { extractIpcError } from '@/utils/ipcError';

/**
 * `PRECONDITION_FAILED` from the compact handlers does **not** mean "archived":
 * `sessionActionRuntime.prepare` uses the same code for an account swap, for a
 * task that must be restored on the computer that runs it, and for a missing
 * native history, and the ACP path reuses it for a non-active row. Only the
 * archived refusal carries this marker (register.ts / sessionActionRuntime.ts),
 * so the copy that tells users to unarchive keys off it — telling a live task's
 * owner to "restore" it would send them looking for an action that is not there.
 * The in-process form keeps the `[CODE]` prefix that `createIpcError` adds,
 * while the IPC round-trip form has it stripped.
 */
const ARCHIVED_REFUSAL_RE = /^(?:\[PRECONDITION_FAILED\]\s*)?Task is archived or deleted(?:[\s.:]|$)/;

/**
 * Which message a failed context compaction shows the user.
 *
 * The compaction entry points live on a task that may refuse to run it: the
 * host answers before the agent is reached, so nothing happens and the usage
 * ring never moves. Naming the actual reason is the whole point — the generic
 * "compaction failed" copy leaves the user with no idea what to change.
 */
export function compactFailureMessageKey(err: unknown): string {
  const ipcError = extractIpcError(err);
  // The task row is gone; sending one message re-creates the runtime.
  if (ipcError?.code === 'NOT_FOUND') return 'ccAgent.sidebar.sessionMenu.compactResumeFirst';
  if (ipcError?.code === 'PRECONDITION_FAILED' && ARCHIVED_REFUSAL_RE.test(ipcError.message)) {
    return 'ccAgent.sidebar.sessionMenu.compactArchived';
  }
  // Account swap, remote-owned task, missing native history, running turn…:
  // reasons the user cannot fix from this button, so do not invent a specific one.
  return 'ccAgent.sidebar.sessionMenu.compactFailed';
}
