import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Navigate } from 'react-router-dom';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { getSessionFor } from '@/lib/makerTransport';
import { registerViewedSessionSource } from '@/lib/sessionAttentionStore';
import { sessionsStore } from '@/lib/sessionsStore';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';
import { SessionEntryError, sessionEntryFailure } from './SessionEntryError';

export function CindyMakeSessionGate({ sessionId, children, sessionSnapshot, viewVisible = true, renderPage }: {
  sessionId?: string;
  children: ReactNode;
  sessionSnapshot?: (Pick<Session, 'id'> & { source?: string | null; deviceLinkDeviceId?: string | null }) | null;
  viewVisible?: boolean;
  renderPage?(session: Session): ReactNode;
}) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const readRemote = () => remoteProjectsStore.getMergedRemoteSessions().find(session => session.id === sessionId)
    ?? (remoteProjectsStore.getCreationPreview(sessionId) ? null : undefined);
  const readLocal = () => sessionId
    ? sessionsStore.getCreationPreview(sessionId) ? null : sessionsStore.findById(sessionId) ?? undefined
    : undefined;
  const remoteSource = useSyncExternalStore(remoteProjectsStore.subscribe, () => {
    const session = readRemote();
    return session === null ? null : session?.source;
  });
  const localSource = useSyncExternalStore(sessionsStore.subscribe, () => {
    const session = readLocal();
    return session === null ? null : session?.source;
  });
  const remotePage = useSyncExternalStore(remoteProjectsStore.subscribe, () => {
    const session = readRemote();
    return session?.source === 'plugin-page' ? session : undefined;
  });
  const localPage = useSyncExternalStore(sessionsStore.subscribe, () => {
    const session = readLocal();
    return session?.source === 'plugin-page' ? session : undefined;
  });
  const snapshotSource = sessionSnapshot && sessionSnapshot.id === sessionId ? sessionSnapshot.source : undefined;
  const listedSource = remoteSource !== undefined ? remoteSource
    : localSource !== undefined ? localSource : snapshotSource;
  const confirmedRef = useRef<{ id: string; source: string | null; owner: typeof owner } | null>(null);
  if (sessionId && listedSource !== undefined) {
    confirmedRef.current = { id: sessionId, source: listedSource, owner };
  }
  const confirmed = confirmedRef.current;
  const knownSource = listedSource !== undefined
    ? listedSource
    : confirmed && confirmed.id === sessionId && confirmed.owner === owner ? confirmed.source : undefined;
  const rememberedPage = useRef<{ owner: ReturnType<typeof getDataOwnerGeneration>; session: Session } | undefined>(undefined);
  const [loadedDetail, setLoaded] = useState<{ session: Session; owner: typeof owner } | null>(null);
  const loaded = loadedDetail?.owner === owner ? loadedDetail.session : null;
  const [failure, setFailure] = useState<{ id: string; reason: ReturnType<typeof sessionEntryFailure> } | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (CINDY_MAKE_ENABLED && !renderPage || !sessionId || knownSource !== undefined) return;
    let cancelled = false;
    setFailure(null);
    void getSessionFor(sessionId).then(session => {
      if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
      if (session?.id === sessionId) {
        setLoaded({ session, owner });
      } else {
        setFailure({ id: sessionId, reason: 'missing' });
      }
    }).catch(error => {
      if (!cancelled && isDataOwnerGenerationCurrent(owner)) setFailure({ id: sessionId, reason: sessionEntryFailure(error) });
    });
    return () => { cancelled = true; };
  }, [sessionId, knownSource, retry, owner, Boolean(renderPage)]);

  const remoteDeviceId = useSyncExternalStore(remoteProjectsStore.subscribe, () => {
    const session = readRemote();
    return session ? (session.deviceLinkDeviceId ?? null) : null;
  });
  const viewedDeviceId =
    sessionSnapshot && sessionSnapshot.id === sessionId
      ? (sessionSnapshot.deviceLinkDeviceId ?? null)
      : localSource !== undefined
        ? null
        : remoteDeviceId;
  const source = knownSource !== undefined ? knownSource : (loaded && loaded.id === sessionId ? loaded.source ?? null : undefined);
  useEffect(() => {
    if (!sessionId || source === undefined || !isDataOwnerGenerationCurrent(owner)) return;
    return registerViewedSessionSource(sessionId, source, owner, {
      visible: viewVisible,
      deviceId: viewedDeviceId,
    });
  }, [sessionId, source, owner, viewVisible, viewedDeviceId]);
  if (!CINDY_MAKE_ENABLED && isCindyMakeSource(source)) {
    return <Navigate to="/cc-agent" replace />;
  }
  if (source === 'plugin-page' && renderPage) {
    const page = remotePage ?? localPage ??
      (sessionSnapshot && sessionSnapshot.id === sessionId && 'title' in sessionSnapshot ? sessionSnapshot as Session : undefined) ??
      (loaded?.id === sessionId ? loaded : null);
    if (page) rememberedPage.current = { owner: getDataOwnerGeneration(), session: page };
    const remembered = rememberedPage.current;
    return remembered && remembered.session.id === sessionId && isDataOwnerGenerationCurrent(remembered.owner)
      ? renderPage(remembered.session) : null;
  }
  if ((!CINDY_MAKE_ENABLED || renderPage) && sessionId && source === undefined) {
    return failure?.id === sessionId
      ? <SessionEntryError reason={failure.reason} onRetry={() => setRetry(value => value + 1)} />
      : null;
  }
  return children;
}
