const TRANSIENT_FILE_READ_ERROR_CODES = new Set([
  'EBUSY',
  'EPERM',
  'EACCES',
  'EMFILE',
  'ENFILE',
  'EAGAIN',
  'EINTR',
  'EIO',
  'ETIMEDOUT',
  'ENOMEM',
  'ESTALE',
]);

export function isTransientFileReadError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && TRANSIENT_FILE_READ_ERROR_CODES.has(code);
}
