/**
 * Which message a failed context compaction shows the user.
 *
 * Compaction can be started from a task that the host refuses to run: archived
 * tasks stay open in the chat view, so both the context ring and the `/compact`
 * slash command are reachable while the host answers `PRECONDITION_FAILED
 * ("Task is archived or deleted")`. Showing the generic "compaction failed"
 * copy there leaves the user with no idea why nothing happened, and the ring
 * never moves because the request never reaches the agent.
 */
export function compactFailureMessageKey(code: string | null | undefined): string {
  switch (code) {
    // The task row is gone; sending one message re-creates the runtime.
    case 'NOT_FOUND':
      return 'ccAgent.sidebar.sessionMenu.compactResumeFirst';
    // Archived (or otherwise frozen) task: nothing can be compacted until restored.
    case 'PRECONDITION_FAILED':
      return 'ccAgent.sidebar.sessionMenu.compactArchived';
    default:
      return 'ccAgent.sidebar.sessionMenu.compactFailed';
  }
}
