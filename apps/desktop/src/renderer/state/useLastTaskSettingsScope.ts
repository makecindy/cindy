import { useSyncExternalStore } from 'react';
import { useCCSessionById } from '@/hooks/useCCSessions';
import { useStickyRemoteSessionDeviceId } from '@/features/device-link/remoteProjectsStore';
import { getLastTaskScope, resolveTaskSettingsScope, subscribeToLastWorkingDir, type TaskSettingsScope } from './lastWorkingDir';

export function useLastTaskSettingsScope(): TaskSettingsScope {
  const { sessionId, scope } = useSyncExternalStore(subscribeToLastWorkingDir, getLastTaskScope);
  const remoteDeviceId = useStickyRemoteSessionDeviceId(sessionId);
  const localSession = useCCSessionById(scope.kind === 'pending' ? sessionId : undefined);
  if (remoteDeviceId) return { kind: 'remote' };
  if (scope.kind === 'pending' && localSession) return resolveTaskSettingsScope(localSession, 'local');
  return scope;
}
