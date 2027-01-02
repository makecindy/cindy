export const SNAPSHOT_TASK_ACTIONS = 'edits, builds, local tests or explicitly requested desktop actions the snapshot cannot perform';

export const SNAPSHOT_CHECKOUT_HINT = 'The read-only snapshot limits plugin calls and web access and cannot control desktop apps. '
  + 'Call cindy_request_worktree with {} or purpose "task" for ' + SNAPSHOT_TASK_ACTIONS + ' (such as clicking a button in an open app). '
  + 'No file edit or Git commit is required. Never use "task" to bypass external plugin or web tool restrictions. '
  + 'A blocked Bash or other tool call alone does not mean this is an external read. '
  + 'When the user explicitly requests an external read, try approved project queries first. Only if those queries cannot perform that external read, call cindy_request_worktree with purpose "external_read". '
  + 'Never bypass any denial.';

export const SNAPSHOT_CHECKOUT_DESCRIPTION = 'Request an isolated checkout to continue the same user request. All snapshot checkout requests require user confirmation. '
  + SNAPSHOT_CHECKOUT_HINT + ' After success end this turn immediately without replying. Confirmation only prepares the checkout. Normal tool permissions and OS desktop permissions still apply.';

export function snapshotCheckoutConfirmation(externalRead: boolean): string {
  return 'Check out an isolated project copy to continue ' + (externalRead ? 'the external query' : 'this task')
    + '. This does not approve commands, network access, plugin calls or desktop actions.';
}
