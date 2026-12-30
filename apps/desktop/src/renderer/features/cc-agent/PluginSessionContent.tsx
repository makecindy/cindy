import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { McpAppCard } from '@/components/chat/McpAppCard';
import { useInstalledGhostByInstance } from '@/cindy-brain/useInstalledGhosts';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { useRemoteSessionActivity, getRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { getSessionOnDevice } from '@/lib/makerTransport';
import { createRemoteSessionSubscription } from '@/lib/remoteSessionSubscription';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';
import { clearSystemSessionAttention, noteRemoteSessionSyncStarted, noteRemoteSessionSyncCompleted,
  setRemoteReceiptDisplayReady } from '@/lib/sessionAttentionStore';
import { useAgentIslandActivity } from '@/state/agentIslandActivity';
import { useRemoteSessionConnection } from './hooks/useRemoteSessionConnection';
import { SessionContentHeaderRegistration } from './SessionContentHeader';

export function PluginSessionContent({ session, ownsRoute, visible }: {
  session: Session;
  ownsRoute: boolean;
  visible: boolean;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const source = session.pluginSession;
  const deviceId = session.deviceLinkDeviceId ?? undefined;
  const ghost = useInstalledGhostByInstance(deviceId ? undefined : source?.instanceId);
  const connection = useRemoteSessionConnection(deviceId);
  const online = connection === 'local' || connection === 'connected';
  const revision = ghost?.approval.state === 'approved' ? ghost.approval.revision : undefined;
  const state = JSON.stringify([deviceId, ghost?.enabled, revision, ghost?.approval.state]);
  const [readyState, setReadyState] = useState<string>();
  const setReady = useCallback((ready: boolean) => setReadyState(ready ? state : undefined), [state]);
  const localActivity = useAgentIslandActivity(deviceId ? '' : session.id);
  const remoteActivity = useRemoteSessionActivity(session.id, deviceId);
  const localAttention = Boolean(localActivity?.attention);
  const localActivityKey = localAttention ? JSON.stringify([localActivity?.phase, localActivity?.completionToken, localActivity?.startedAtMs, localActivity?.turnGeneration, localActivity?.lastActivityAtMs]) : '';
  const readAttempt = useRef<{ key: string; attempted: boolean; activityKey: string } | null>(null);

  useEffect(() => {
    if (!deviceId || !visible || !online) return;
    const subscription = createRemoteSessionSubscription(deviceId, session.id);
    void subscription.subscribe().catch(() => undefined);
    return subscription.release;
  }, [deviceId, online, session.id, visible]);

  useEffect(() => {
    if (!visible || !online || readyState !== state || (deviceId ? !remoteActivity?.attention : !localAttention && window.electronAPI?.platform !== 'win32')) {
      readAttempt.current = null;
      return;
    }
    const id = session.id;
    const key = JSON.stringify([id, state]);
    if (!readAttempt.current || readAttempt.current.key !== key) readAttempt.current = { key, attempted: false, activityKey: localActivityKey };
    else if (localAttention && readAttempt.current.activityKey !== localActivityKey) readAttempt.current.attempted = false;
    readAttempt.current.activityKey = localActivityKey;
    const owner = getDataOwnerGeneration();
    let current = true;
    let syncing = false;
    const foreground = () => document.visibilityState === 'visible' && document.hasFocus();
    const read = () => {
      if (!foreground() || !isDataOwnerGenerationCurrent(owner)) return;
      if (!deviceId) {
        if (!readAttempt.current?.attempted) {
          clearSystemSessionAttention(id, 'passive', undefined, { dismissReadCompletions: true });
          if (readAttempt.current) readAttempt.current.attempted = true;
        }
        return;
      }
      if (syncing || getStickySessionDeviceId(id) !== deviceId) return;
      syncing = true;
      setRemoteReceiptDisplayReady(id, true);
      clearSystemSessionAttention(id);
      const generation = noteRemoteSessionSyncStarted(id);
      void getSessionOnDevice(id, deviceId).then(row => {
        if (current && foreground() && isDataOwnerGenerationCurrent(owner) &&
            getStickySessionDeviceId(id) === deviceId && getRemoteSessionActivity(id, deviceId) === remoteActivity &&
            row?.source === 'plugin-page' && row.status !== 'deleted') noteRemoteSessionSyncCompleted(id, generation);
      }).catch(() => undefined).finally(() => { syncing = false; });
    };
    const visibilityChanged = () => {
      if (!foreground()) {
        if (readAttempt.current) readAttempt.current.attempted = false;
        if (deviceId) setRemoteReceiptDisplayReady(id, false);
      } else read();
    };
    read();
    window.addEventListener('focus', read);
    window.addEventListener('blur', visibilityChanged);
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => {
      current = false;
      if (deviceId) setRemoteReceiptDisplayReady(id, false);
      window.removeEventListener('focus', read);
      window.removeEventListener('blur', visibilityChanged);
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, [deviceId, localActivityKey, localAttention, online, readyState, remoteActivity, session.id, state, visible]);

  return <section className="flex h-full min-h-0 flex-col" aria-label={session.title}>
    {ownsRoute && <SessionContentHeaderRegistration session={session} />}
    {visible && (online ? <McpAppCard key={state}
      sessionId={session.id} clientId="session-page" title={ghost?.manifest.name ?? source?.name ?? session.title}
      source="session" pageSessionDeviceId={deviceId ?? null} sizing="fill" chrome="panel"
      onManagePlugin={source && !deviceId ? () => navigate(ghost ? `/plugins?ghost=${encodeURIComponent(source.instanceId)}` : '/plugins') : undefined}
      onPageReady={setReady} /> : <p role="status" className="px-3 py-4 text-13 text-[var(--text-secondary)]">
      {t('mcpApps.sessionOffline')}
    </p>)}
  </section>;
}
