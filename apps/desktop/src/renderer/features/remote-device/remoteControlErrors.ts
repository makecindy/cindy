export function remoteControlErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message?: unknown }).message ?? '');
  }
  return String(error ?? '');
}

export function isUnsupportedControlError(error: unknown): boolean {
  return /\b(INVALID_REQUEST|INVALID_LEASE|CHANNEL_NOT_ALLOWED|UNSUPPORTED_CAPABILITY)\b/.test(
    remoteControlErrorMessage(error),
  );
}
