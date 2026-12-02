import { startSharedTaskAccessWatch, type SharedTaskAccessWatchOptions } from '@cindy/device-link';
import { ApiError } from '@/api/client';

/** Only an authoritative missing membership ends access; network failures do not. */
export function isSharedTaskGone(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && error.code === 'NOT_FOUND';
}

export function watchSharedTaskAccess(options: Omit<SharedTaskAccessWatchOptions, 'isGone'>) {
  return startSharedTaskAccessWatch({ ...options, isGone: isSharedTaskGone });
}
