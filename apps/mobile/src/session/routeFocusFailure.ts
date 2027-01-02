import { formatRemoteError } from '@cindy/maker-shared/device-link-contract';
import { isOptimisticConnectionError } from '@/components/connectionBannerVisibility';
import { classifySyncErrorCode } from '@/debug/syncErrorCode';

export type RouteFocusFailure = 'notFound' | 'unreachable' | 'error';

export function classifyRouteFocusFailure(error: unknown): RouteFocusFailure {
  if (classifySyncErrorCode(error) === 'SYNC_NOT_FOUND') return 'notFound';
  return isOptimisticConnectionError(formatRemoteError(error)) ? 'unreachable' : 'error';
}
