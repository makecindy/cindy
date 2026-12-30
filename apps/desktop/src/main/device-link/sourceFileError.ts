import { safeAttachmentDisplayName } from '../../shared/attachmentSafety';
import { createIpcError, isIpcError } from '../../shared/ipc-errors';

export function createSourceFileAccessError() {
  return createIpcError('DEVICE_LINK_MEDIA_ACCESS_DENIED',
    'Cannot read the source attachment. Save a copy to an accessible folder, remove the original attachment, and add the copy again.');
}

export function isSourceFileAccessError(error: unknown, source: string | Buffer): boolean {
  if (isIpcError(error) && error.code === 'DEVICE_LINK_MEDIA_ACCESS_DENIED') return true;
  if (typeof source !== 'string' || !error || typeof error !== 'object') return false;
  const { code, syscall, path } = error as NodeJS.ErrnoException;
  return (code === 'EPERM' || code === 'EACCES')
    && path === source
    && (syscall === 'open' || syscall === 'stat' || syscall === 'fstat' || syscall === 'read');
}

export function isSourceFileMissingError(error: unknown, source: string | Buffer): boolean {
  if (typeof source !== 'string' || !error || typeof error !== 'object') return false;
  const { code, syscall, path } = error as NodeJS.ErrnoException;
  return code === 'ENOENT' && path === source && (syscall === 'open' || syscall === 'stat');
}

export function createSourceFileMissingError(name: unknown) {
  return createIpcError('ATTACHMENT_SOURCE_UNAVAILABLE', safeAttachmentDisplayName(name) ?? '', { cause: { code: 'ENOENT' } });
}

export function sourceFileReadError(error: Error, source: string | Buffer): Error {
  const { code, syscall, path } = error as NodeJS.ErrnoException;
  if (isSourceFileAccessError(error, source)
    || (typeof source === 'string' && path === undefined
      && (code === 'EPERM' || code === 'EACCES')
      && (syscall === 'fstat' || syscall === 'read'))) {
    return createSourceFileAccessError();
  }
  return error;
}

export async function withSourceFileHandleContext<T>(
  source: string | Buffer,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw error instanceof Error ? sourceFileReadError(error, source) : error;
  }
}
