const FAILURE_KEYS: ReadonlyArray<readonly [marker: string, key: string]> = [
  ['FILE_PEER_CANCELLED', 'composer.upload.interrupted'],
  ['FILE_PEER_TIMEOUT', 'composer.upload.timeout'],
  ['FILE_PEER_UNAVAILABLE', 'composer.upload.peerUnavailable'],
];

const PEER_FAMILY_MARKER = 'FILE_PEER_';

function failureText(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? `${error.message} ${code}` : error.message;
  }
  return String(error);
}

export function attachmentUploadFailureKey(error: unknown): string | null {
  const text = failureText(error);
  for (const [marker, key] of FAILURE_KEYS) {
    if (text.includes(marker)) return key;
  }
  if (text.includes(PEER_FAMILY_MARKER)) return 'composer.upload.interrupted';
  return null;
}
