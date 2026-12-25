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
  assertCurrent(): void;
  log: { warn(message: string, meta?: Record<string, unknown>): void };
}

export interface PostUninstallOutcome {
  pending: readonly PostUninstallStep[];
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
