import { formatRemoteError } from '@cindy/maker-shared/device-link-contract';
import { classifyMediaUploadErrorCode } from '@cindy/maker-shared/diagnostic-events';

export function attachmentSendFailureCode(error: unknown) {
  try {
    const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
    const safeCode = code === 'ENOSPC' || code === 'EDQUOT' ? 'INSUFFICIENT_STORAGE'
      : code === 'EACCES' || code === 'EPERM' ? 'FORBIDDEN' : undefined;
    return classifyMediaUploadErrorCode({ code: safeCode });
  } catch {
    return 'UPLOAD_FAILED';
  }
}

const FAILURE_KEYS: ReadonlyArray<readonly [marker: string, key: string]> = [
  ['ATTACHMENT_HANDOFF_BUSY', 'composer.upload.preparing'],
  ['ATTACHMENT_DELIVERING', 'composer.upload.preparing'],
  ['FILE_PEER_CANCELLED', 'composer.upload.interrupted'],
  ['FILE_PEER_TIMEOUT', 'composer.upload.timeout'],
  ['FILE_PEER_UNAVAILABLE', 'composer.upload.peerUnavailable'],
  ['E_FILE_NOT_COPIED', 'composer.upload.copyFailed'],
  ['OUTBOX_FILE_COPY_FAILED', 'composer.upload.copyFailed'],
  ['OUTBOX_STORAGE_UNAVAILABLE', 'composer.upload.copyFailed'],
];

const PEER_FAMILY_MARKER = 'FILE_PEER_';

export class AttachmentCopyError extends Error {
  readonly code = 'E_FILE_NOT_COPIED';
}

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

export function attachmentFailureMessage(error: unknown, translate: (key: string) => string, fallbackKey?: string): string {
  const key = attachmentUploadFailureKey(error) ?? fallbackKey;
  return key ? translate(key) : formatRemoteError(error);
}

const SILENT_ATTACHMENT_FAILURE_KEYS = [
  'composer.upload.cancelled',
  'composer.upload.sessionExpiredImage',
  'composer.upload.sessionExpiredFile',
  'composer.upload.emptyFile',
  'composer.upload.emptyImage',
] as const;

const PREPARATION_FAILURE_KEYS = [
  ...SILENT_ATTACHMENT_FAILURE_KEYS,
  'composer.upload.noFileRead',
  'composer.upload.noImageRead',
  'composer.upload.timeout',
  'interaction.contextSheet.photoNotReadable',
  'interaction.contextSheet.icloudTimeout',
] as const;

export function attachmentPreparationFailureMessage(error: unknown, translate: (key: string) => string): string {
  if (error instanceof Error && PREPARATION_FAILURE_KEYS.some(key => error.message === translate(key))) return error.message;
  return attachmentFailureMessage(error, translate, 'composer.upload.prepareFailed');
}

export type AttachmentFailureDiagnostic =
  | { report: false }
  | { report: true; error: unknown };

export function attachmentFailureDiagnostic(
  error: unknown,
  translate: (key: string) => string,
): AttachmentFailureDiagnostic {
  try {
    if (error instanceof AttachmentCopyError) error = error.cause;
    if (error && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError') return { report: false };
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
    if (message) {
      if (SILENT_ATTACHMENT_FAILURE_KEYS.some((key) => message === translate(key))) return { report: false };
      if (message === translate('composer.upload.timeout')) return { report: true, error: { code: 'TIMEOUT' } };
    }
    if (failureText(error).includes('FILE_PEER_CANCELLED')) return { report: false };
    return { report: true, error };
  } catch {
    return { report: false };
  }
}
