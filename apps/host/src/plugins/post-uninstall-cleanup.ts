/**
 * Post-uninstall UI cleanup that must stay bound to the account that committed
 * the uninstall.
 *
 * The package, approval receipt and private state are settled by GhostManager's
 * uninstall journal. What remains here are derived views (recent usage,
 * recommendations, unread badge, deposit ledger references, library orphan
 * marker). Each one is a real write or push, so the caller's admission (owner
 * still active, profile not held) is re-checked immediately before it runs.
 *
 * When admission is lost mid-way, the remaining steps are returned so the
 * caller can keep them for the same account and replay them after resume. A
 * failed step is logged and skipped: these views are derived state, and one bad
 * store must not block the rest of the cleanup.
 */

/**
 * Thrown by `assertCurrent` when post-uninstall cleanup has been permanently
 * superseded (owner switched, app session generation changed, or the same
 * plugin was reinstalled). Remaining steps are discarded rather than retained
 * for a future resume.
 */
export class PostUninstallSupersededError extends Error {
  readonly superseded = true as const;

  constructor(message = 'Post-uninstall cleanup superseded') {
    super(message);
    this.name = 'PostUninstallSupersededError';
  }
}

function isSupersededError(error: unknown): boolean {
  return (
    error instanceof PostUninstallSupersededError ||
    (typeof error === 'object' && error !== null && (error as { superseded?: unknown }).superseded === true)
  );
}

export interface PostUninstallStep {
  name: string;
  run(assertCurrent: () => void): unknown;
}

export interface PostUninstallContext {
  /** Throws when the step must not run (temporary pause or permanent supersession). */
  assertCurrent(): void;
  log: { warn(message: string, meta?: Record<string, unknown>): void };
}

export interface PostUninstallOutcome {
  /** Steps that did not run because admission was temporarily paused, in their original order. */
  pending: readonly PostUninstallStep[];
  /** True when cleanup was permanently invalidated (owner change or reinstall). */
  superseded: boolean;
}

export async function runPostUninstallSteps(
  steps: readonly PostUninstallStep[],
  context: PostUninstallContext,
): Promise<PostUninstallOutcome> {
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (!step) break;
    try {
      context.assertCurrent();
    } catch (error) {
      // Permanent supersession discards the rest; temporary pause keeps them for resume.
      return isSupersededError(error)
        ? { pending: [], superseded: true }
        : { pending: steps.slice(index), superseded: false };
    }
    try {
      await step.run(context.assertCurrent);
    } catch (error) {
      try {
        context.assertCurrent();
      } catch (admissionError) {
        return isSupersededError(admissionError)
          ? { pending: [], superseded: true }
          : { pending: steps.slice(index), superseded: false };
      }
      if (isSupersededError(error)) {
        return { pending: [], superseded: true };
      }
      context.log.warn('plugin post-uninstall cleanup failed', {
        step: step.name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { pending: [], superseded: false };
}
