export async function closeSharedTasksBeforeAccountHandover(options: {
  closeSharedTasks(): Promise<void>;
  releaseOwnership(): Promise<void>;
  onClosureFailure(error: unknown): void;
  onReleaseFailure(error: unknown): void;
}): Promise<void> {
  try {
    await options.closeSharedTasks();
  } catch (error) {
    options.onClosureFailure(error);
    throw error;
  } finally {
    try {
      await options.releaseOwnership();
    } catch (error) {
      options.onReleaseFailure(error);
    }
  }
}
