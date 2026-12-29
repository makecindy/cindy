import { useCallback, useEffect, useState } from 'react';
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

  useEffect(() => {
    if (!deviceId || !visible || !online) return;
    const subscription = createRemoteSessionSubscription(deviceId, session.id);
    void subscription.subscribe().catch(() => undefined);
    return subscription.release;
  }, [deviceId, online, session.id, visible]);

  useEffect(() => {
    if (!visible || !online || readyState !== state || !(deviceId ? remoteActivity : localActivity)?.attention) return;
    const id = session.id;
    const owner = getDataOwnerGeneration();
    let current = true;
    let syncing = false;
    const foreground = () => document.visibilityState === 'visible' && document.hasFocus();
    const read = () => {
      if (!foreground() || !isDataOwnerGenerationCurrent(owner)) return;
      if (!deviceId) {
        clearSystemSessionAttention(id, 'passive', undefined, { dismissReadCompletions: true });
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
      if (deviceId && !foreground()) setRemoteReceiptDisplayReady(id, false);
      else read();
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
  }, [deviceId, localActivity, online, readyState, remoteActivity, session.id, state, visible]);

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
