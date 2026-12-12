const RETRYABLE_RM_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EMFILE', 'ENFILE']);

export type RemoveDirectoryFn = (
  target: string,
  options: { recursive: true; force: true },
) => Promise<void>;

export async function removeDirectoryWithBoundedRetries(
  rmFn: RemoveDirectoryFn,
  targetPath: string,
  maxAttempts = 3,
  retryDelayMs = 100,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rmFn(targetPath, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (attempt >= maxAttempts || !code || !RETRYABLE_RM_CODES.has(code)) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
    }
  }
}
