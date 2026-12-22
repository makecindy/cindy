import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  PROVIDER_SHARE_GROUP_STATUS_REQUEST,
  readProviderShareGroupSize,
  readProviderShareGroupStatus,
  readProviderMetadataContinuity,
  type ProviderShareGroupState,
} from '@cindy/device-link';

import { Button } from '@/components/ui/button';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerIdCurrent } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import {
  canProbeModelCatalogTransport,
  invokeModelCatalog,
  isModelCatalogAccessRevokedError,
  isModelCatalogNotConnectedError,
  isModelCatalogOfflineError,
  isModelCatalogTargetDisconnected,
  isModelCatalogTargetRevoked,
  MODEL_CATALOG_TARGET_OFFLINE,
  MODEL_CATALOG_TARGET_REVOKED,
  modelCatalogTransportDeviceId,
  modelCatalogTransportErrorMessage,
  probeModelCatalogTransportReady,
  requiresPrimaryDeviceLink,
} from '@/lib/invokeModelCatalog';

const REFRESH_MS = 15_000;
const COPY = 'providerShare.received.groupStatus';
const isVisible = () => document.visibilityState !== 'hidden';

export function SharedProviderGroupStatus({
  deviceId, providerId, initialSize, compact = false,
}: { deviceId: string; providerId: string; initialSize: number; compact?: boolean }) {
  const { t } = useTranslation();
  const [snapshot, setSnapshot] = useState<{ size: number | null; states: ProviderShareGroupState[] | null }>({
    size: initialSize, states: null,
  });
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let pending = false;
    let requestSeq = 0;
    let queuedReload = false;
    let queuedTransportRecovery = false;
    let needsTransportRecovery = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const owner = getDataOwnerGeneration();
    const transportDeviceId = modelCatalogTransportDeviceId(deviceId);
    const primaryTransport = requiresPrimaryDeviceLink(deviceId);
    const current = () => !cancelled && isDataOwnerIdCurrent(owner);
    const requestReload = (transportRecoveryOnly = false) => {
      if (!current() || !isVisible() || isModelCatalogTargetRevoked(deviceId)) return;
      if (pending) {
        if (transportRecoveryOnly) queuedTransportRecovery = true;
        else queuedReload = true;
        return;
      }
      void reload();
    };
    const reload = async () => {
      if (!current() || pending || !isVisible()) return;
      clearTimeout(timer);
      queuedReload = false;
      queuedTransportRecovery = false;
      const seq = ++requestSeq;
      const generation = getDataOwnerGeneration();
      const canApply = () => current() && seq === requestSeq && isDataOwnerGenerationCurrent(generation);
      pending = true;
      setLoading(true);
      try {
        const dl = window.electronAPI?.deviceLink;
        if (!dl) throw new Error('device-link IPC not available');
        if (isModelCatalogTargetRevoked(deviceId)) {
          needsTransportRecovery = true;
          throw new Error(MODEL_CATALOG_TARGET_REVOKED);
        }
        if (isModelCatalogTargetDisconnected(deviceId)) {
          needsTransportRecovery = true;
          throw new Error(MODEL_CATALOG_TARGET_OFFLINE);
        }
        if (canProbeModelCatalogTransport(dl, deviceId)) {
          const status = await probeModelCatalogTransportReady(dl, deviceId);
          if (!canApply()) return;
          if (status !== 'ready') {
            needsTransportRecovery = true;
            throw new Error(modelCatalogTransportErrorMessage(status));
          }
        }
        const raw = await invokeModelCatalog(dl, deviceId, 'maker:provider:list', [
          { [PROVIDER_SHARE_GROUP_STATUS_REQUEST]: true },
        ], { transportProbed: true }) as { providers?: Array<{ id?: string }> };
        if (!canApply()) return;
        const provider = Array.isArray(raw?.providers) ? raw.providers.find((entry) => entry?.id === providerId) : null;
        if (!provider) throw new Error('Shared provider missing');
        const states = readProviderShareGroupStatus(provider);
        needsTransportRecovery = false;
        setSnapshot({ size: readProviderShareGroupSize(provider),
          states: readProviderMetadataContinuity(raw)?.stale ? states?.map(() => 'unknown') ?? null : states });
        setFailed(false);
      } catch (error) {
        if (
          seq === requestSeq
          && (
            isModelCatalogAccessRevokedError(error)
            || isModelCatalogNotConnectedError(error)
            || isModelCatalogOfflineError(error)
          )
        ) {
          needsTransportRecovery = true;
        }
        if (!canApply()) return;
        setSnapshot((previous) => ({ ...previous, states: null }));
        setFailed(true);
      } finally {
        if (seq === requestSeq) {
          pending = false;
          if (current()) {
            if (isVisible() && (queuedReload || (queuedTransportRecovery && needsTransportRecovery))) {
              void reload();
            } else {
              setLoading(false);
              if (!compact && isVisible() && (!primaryTransport || !needsTransportRecovery)) {
                timer = setTimeout(() => void reload(), REFRESH_MS);
              }
            }
          }
        }
      }
    };
    const onVisibility = () => {
      clearTimeout(timer);
      if (isVisible()) requestReload(false);
    };
    const dl = window.electronAPI?.deviceLink;
    const offStatus = primaryTransport
      ? dl?.onStatusChanged?.(({ status, directDataDeviceIds }) => {
          if (status === 'online' || directDataDeviceIds?.includes(transportDeviceId)) {
            if (needsTransportRecovery || pending) requestReload(true);
          }
        })
      : undefined;
    const offReopened = primaryTransport
      ? dl?.onPeerLinkReopened?.((event) => {
          if (event.deviceId === transportDeviceId && (needsTransportRecovery || pending)) {
            requestReload(true);
          }
        })
      : undefined;
    const offControl = primaryTransport
      ? dl?.onControlTargetChanged?.((event) => {
          if (event.deviceId === transportDeviceId && event.enabled && (needsTransportRecovery || pending)) {
            requestReload(true);
          }
        })
      : undefined;
    const offAccessRevoked = primaryTransport
      ? dl?.onAccessRevoked?.((event) => {
          if (event.deviceId !== transportDeviceId) return;
          requestSeq += 1;
          pending = false;
          queuedReload = false;
          queuedTransportRecovery = false;
          clearTimeout(timer);
          needsTransportRecovery = true;
          if (!current()) return;
          setSnapshot((previous) => ({ ...previous, states: null }));
          setFailed(true);
          setLoading(false);
        })
      : undefined;
    let wasDisconnected = isModelCatalogTargetDisconnected(deviceId);
    const offDisconnected = primaryTransport
      ? remoteProjectsStore.subscribe(() => {
          const disconnected = isModelCatalogTargetDisconnected(deviceId);
          if (disconnected === wasDisconnected) return;
          wasDisconnected = disconnected;
          if (!disconnected && (needsTransportRecovery || pending)) requestReload(true);
        })
      : undefined;
    let wasRevoked = isModelCatalogTargetRevoked(deviceId);
    const offRevokedStore = primaryTransport
      ? revokedDevicesStore.subscribe(() => {
          const revoked = isModelCatalogTargetRevoked(deviceId);
          if (revoked === wasRevoked) return;
          wasRevoked = revoked;
          if (revoked) {
            requestSeq += 1;
            pending = false;
            queuedReload = false;
            queuedTransportRecovery = false;
            clearTimeout(timer);
            needsTransportRecovery = true;
            if (!current()) return;
            setSnapshot((previous) => ({ ...previous, states: null }));
            setFailed(true);
            setLoading(false);
            return;
          }
          if (needsTransportRecovery || pending) requestReload(true);
        })
      : undefined;
    void reload();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      offStatus?.();
      offReopened?.();
      offControl?.();
      offAccessRevoked?.();
      offDisconnected?.();
      offRevokedStore?.();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [deviceId, providerId, refresh, compact]);

  if (snapshot.size === null && !failed) return null;
  const states = snapshot.states;
  const ready = states?.filter((state) => state === 'available' || (!compact && state === 'busy')).length ?? 0;
  const unknown = !states || states.includes('unknown') || (compact && states.includes('busy'));
  const summary = failed ? t(`${COPY}.failed`)
    : !states ? t(`${COPY}.${loading ? 'loading' : 'unsupported'}`)
      : ready > 0 ? t(`${COPY}.summary`, { ready, total: states.length })
        : unknown ? t(`${COPY}.unconfirmed`) : t(`${COPY}.noneReady`);
  if (compact) {
    return (
      <p role="status" title={t(`${COPY}.note`)} className="w-0 min-w-full px-3 py-1.5 text-12 text-[var(--text-secondary)]">
        {summary}
      </p>
    );
  }
  return (
    <section data-testid="shared-provider-group-status" className="shrink-0 border-t border-[var(--settings-theme-card-border)] px-5 py-3">
      <div className="mb-2 flex items-center justify-between gap-3">
        <h3 className="text-13 font-medium text-[var(--settings-section-title)]">{t(`${COPY}.title`)}</h3>
        <Button variant="secondary" size="sm" disabled={loading} onClick={() => setRefresh((value) => value + 1)}>
          {t(`${COPY}.refresh`)}
        </Button>
      </div>
      <p role="status" className="mb-2 text-12 leading-[1.5] text-[var(--text-secondary)]">{summary}</p>
      <ul className="max-h-64 overflow-y-auto rounded-xl border border-[var(--settings-theme-card-border)]">
        {Array.from({ length: snapshot.size ?? initialSize }, (_, index) => {
          const state = states?.[index] ?? 'unknown';
          const available = state === 'available' || state === 'busy';
          return (
            <li key={index} className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--settings-theme-card-border)] px-3 py-2.5 first:border-t-0">
              <span className="text-13 text-[var(--text-primary)]">{t(`${COPY}.computer`, { number: index + 1 })}</span>
              <span className="inline-flex items-center gap-1.5 text-12 text-[var(--text-secondary)]">
                <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: available ? 'var(--remote-status-ready)' : 'var(--remote-status-disconnected)' }} />
                {t(`${COPY}.state.${state}`)}
              </span>
            </li>
          );
        })}
      </ul>
      <p className="mt-2 text-12 leading-[1.5] text-[var(--text-tertiary)]">{t(`${COPY}.note`)}</p>
      {states?.includes('needs-update') && (
        <p className="mt-1 text-12 leading-[1.5] text-[var(--text-secondary)]">{t(`${COPY}.updateNote`)}</p>
      )}
    </section>
  );
}
