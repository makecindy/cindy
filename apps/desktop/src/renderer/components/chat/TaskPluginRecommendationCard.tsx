import { createContext, useContext, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, EyeOff, Ghost } from 'lucide-react';
import { parseRemoteResourceChangedPayload, REMOTE_RESOURCE_CHANGED_CHANNEL } from '@cindy/device-link';

import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Tip } from '@/components/ui/tooltip';
import { GhostInstallConsentContent, GHOST_INSTALL_CONSENT_TEXT_CLASS, ghostInstallConsentSourceLabel } from '@/cindy-brain/GhostInstallConsentHost';
import { useDeviceLinkReconnectEpoch } from '@/features/device-link/useDeviceLinkReconnectEpoch';
import { pluginMarketErrorKey } from '@/features/plugin/lib/pluginMarketErrorKey';
import { invokePluginManagement } from '@/features/plugin/remotePluginManagementClient';
import { isWindowShown, useWindowShown } from '@/hooks/useWindowVisible';
import { extractIpcError } from '@/utils/ipcError';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushStampCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { PLUGIN_TASK_RECOMMENDATIONS_COLLECTION, type TaskPluginRecommendation, type TaskPluginRecommendationBatch } from '../../../shared/pluginMarket';
import { GhostTaskCardFrame, GhostTaskCardPanel } from './GhostSummonCard';
import { installRemoteTaskPluginRecommendation, readRemoteTaskPluginRecommendation } from './remoteTaskPluginRecommendation';

type TaskPluginRecommendationContextValue = {
  batch: TaskPluginRecommendationBatch | null;
  deviceId?: string;
  remoteInstallSignal?: RefObject<AbortSignal | null>;
};

export const TaskPluginRecommendationContext = createContext<TaskPluginRecommendationContextValue>({ batch: null });

/** Discovery happens on the task device after input acceptance. This only reads the resulting card. */
export function useTaskPluginRecommendations(taskId?: string, deviceId?: string, viewVisible = true): TaskPluginRecommendationContextValue {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const visible = useWindowShown() && viewVisible;
  const canRead = useEffectEvent(() => visible && isWindowShown());
  const syncRead = useRef<((epoch: number) => void) | null>(null);
  const link = window.electronAPI?.deviceLink;
  const reconnectEpoch = useDeviceLinkReconnectEpoch(
    taskId && owner.dataOwnerId && typeof link?.onPresenceChanged === 'function' && typeof link.onStatusChanged === 'function'
      ? deviceId : undefined,
  );
  const [cached, setCached] = useState<{ owner: typeof owner; deviceId?: string; batch: TaskPluginRecommendationBatch | null }>();
  const remoteInstallSignal = useRef<AbortSignal | null>(null);
  useEffect(() => {
    if (!taskId || !deviceId || !owner.dataOwnerId) return;
    // A new recommendation can replace a message card while its confirmation is open.
    const controller = new AbortController();
    remoteInstallSignal.current = controller.signal;
    return () => {
      remoteInstallSignal.current = null;
      controller.abort();
    };
  }, [taskId, deviceId, owner]);

  useEffect(() => {
    if (!taskId || !owner.dataOwnerId || !window.electronAPI) return;
    const { pluginMarket: market, deviceLink: link } = window.electronAPI;
    if (deviceId ? !link?.onRemotePush : !market?.taskRecommendations || !market.onTaskRecommendationsChanged) return;
    let disposed = false;
    let inFlight = false;
    let needsRead = true;
    let observedEpoch: number | undefined;
    const read = () => {
      if (disposed || inFlight || !needsRead || !canRead() || !isDataOwnerGenerationCurrent(owner)) return;
      needsRead = false;
      inFlight = true;
      const settle = (batch: TaskPluginRecommendationBatch | null, failed: boolean) => {
        inFlight = false;
        if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
        // Any invalidation during the request supersedes its result, even while hidden.
        if (needsRead) {
          read();
          return;
        }
        if (!canRead()) {
          needsRead = true;
          return;
        }
        needsRead = failed;
        setCached({ owner, deviceId, batch });
      };
      const pending = deviceId ? readRemoteTaskPluginRecommendation(deviceId, taskId) : market.taskRecommendations(taskId);
      void pending.then(batch => settle(batch, false), () => settle(null, true));
    };
    const invalidate = () => {
      needsRead = true;
      read();
    };
    const unsubscribe = deviceId
      ? link.onRemotePush((push, stamp) => {
          if (push.deviceId !== deviceId || push.channel !== REMOTE_RESOURCE_CHANGED_CHANNEL ||
              !isDeviceLinkRemotePushCurrent(push, stamp)) return;
          const update = parseRemoteResourceChangedPayload(push.payload);
          if (update?.collectionId === PLUGIN_TASK_RECOMMENDATIONS_COLLECTION &&
              update.resourceRefs?.some(ref => ref.id === taskId)) invalidate();
        })
      : market.onTaskRecommendationsChanged((changedTaskId, stamp) => {
          if (changedTaskId === taskId && isDataOwnerPushStampCurrent(stamp)) invalidate();
        });
    syncRead.current = (epoch) => {
      if (epoch !== observedEpoch) {
        observedEpoch = epoch;
        needsRead = true;
      }
      read();
    };
    return () => {
      disposed = true;
      syncRead.current = null;
      unsubscribe();
    };
  }, [taskId, owner, deviceId]);

  // Reconnect and visibility share the same in-flight read for this task.
  useEffect(() => {
    syncRead.current?.(reconnectEpoch);
  }, [taskId, owner, deviceId, visible, reconnectEpoch]);

  const batch = cached?.owner === owner && cached.deviceId === deviceId && cached.batch?.taskId === taskId ? cached.batch : null;
  return useMemo(() => ({ batch, deviceId, remoteInstallSignal }), [batch, deviceId]);
}

export function TaskPluginRecommendationSlot({ messageClientId }: { messageClientId?: string }) {
  const { batch, deviceId } = useContext(TaskPluginRecommendationContext);
  if (!batch || batch.messageClientId !== messageClientId) return null;
  return <TaskPluginRecommendationCard key={JSON.stringify([deviceId, batch.messageClientId])} items={batch.items}
    mute={async id => {
      if (deviceId) await invokePluginManagement(deviceId, 'mute-task-recommendation', { taskId: batch.taskId, pluginId: id });
      else await window.electronAPI.pluginMarket.muteTaskRecommendation(batch.taskId, id);
    }} />;
}

export function TaskPluginRecommendationCard({ items, mute }: {
  items: readonly TaskPluginRecommendation[];
  mute(pluginId: string): Promise<void>;
}) {
  const { t } = useTranslation();
  const confirmation = useOptionalConfirmDialog();
  const { deviceId, remoteInstallSignal } = useContext(TaskPluginRecommendationContext);
  const working = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<Partial<Record<string, { status: 'installed' | 'stale' | 'hidden' | 'error'; text?: string }>>>({});
  const visible = items.filter(item => result[item.pluginId]?.status !== 'hidden');
  if (!visible.length) return null;

  async function act(item: TaskPluginRecommendation, action: 'install' | 'mute'): Promise<void> {
    if (working.current) return;
    working.current = true;
    setBusy(item.pluginId);
    setResult(previous => ({ ...previous, [item.pluginId]: undefined }));
    try {
      if (action === 'install') {
        if (deviceId) {
          if (!confirmation) throw new Error('[PRECONDITION_FAILED] Install confirmation unavailable');
          const signal = remoteInstallSignal?.current;
          if (!signal) throw new Error('[MUTATION_CANCELLED] Task changed');
          await installRemoteTaskPluginRecommendation(deviceId, item, (request, signal) => {
            const { facts, origin, communityMarket, originSource } = request;
            return confirmation.confirm({
              title: t('settings.ghosts.installConsent.installTitle', { name: facts.name }),
              description: t('settings.ghosts.installConsent.installMeta', {
                version: facts.version, source: ghostInstallConsentSourceLabel(t, request),
              }),
              content: <GhostInstallConsentContent facts={facts} origin={origin} communityMarket={communityMarket} originSource={originSource} />,
              confirmText: t('settings.ghosts.installConsent.confirmInstall'),
              cancelText: t('settings.ghosts.installConsent.cancel'),
              textClassName: GHOST_INSTALL_CONSENT_TEXT_CLASS,
              maxWidth: 440,
            }, signal);
          }, signal);
        } else {
          await window.electronAPI.pluginMarket.install(item.pluginId, {
            expectedReleaseId: item.releaseId,
            allowSourceReplacement: false,
            installSource: 'task_scene_recommendation',
          });
        }
      } else {
        await mute(item.pluginId);
      }
      setResult(previous => ({ ...previous, [item.pluginId]: { status: action === 'install' ? 'installed' : 'hidden' } }));
    } catch (error) {
      const code = extractIpcError(error)?.code;
      if (code === 'MUTATION_CANCELLED') return;
      setResult(previous => ({ ...previous, [item.pluginId]: {
        status: action === 'install' && (code === 'PRECONDITION_FAILED' || code === 'NOT_FOUND') ? 'stale' : 'error',
        text: t(pluginMarketErrorKey(error)),
      } }));
    } finally {
      working.current = false;
      setBusy(null);
    }
  }

  const title = t('chat.pluginRecommendation.title');
  const busyHint = busy === null ? undefined : t('ccAgent.agentStatus.working');
  return (
    <GhostTaskCardFrame label={title}>
      <GhostTaskCardPanel className="grid gap-2">
        <div className="text-15 font-medium text-[var(--text-primary)]">{title}</div>
        <ul role="list" className="grid list-none gap-2">
          {visible.map(item => {
            const outcome = result[item.pluginId];
            const installLabel = t('chat.pluginRecommendation.install', { name: item.name });
            const muteLabel = t('chat.pluginRecommendation.muteNamed', { name: item.name });
            const stale = outcome?.status === 'stale';
            return (
              <li key={item.pluginId} className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <Ghost size={16} aria-hidden="true" className="shrink-0 text-[var(--text-secondary)]" />
                  <span className="break-all text-13 text-[var(--text-primary)]">{item.name}</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {outcome?.status === 'installed' ? (
                    <span role="status" className="text-13 text-[var(--text-secondary)]">{t('chat.pluginRecommendation.installed')}</span>
                  ) : (
                    <>
                      <Tip text={busyHint ?? (stale ? outcome.text : installLabel)}>
                        <Button size="sm" variant="secondary" className="w-7 px-0"
                          aria-label={installLabel} disabled={busy !== null || stale}
                          onClick={() => void act(item, 'install')}>
                          <Download size={14} aria-hidden="true" />
                        </Button>
                      </Tip>
                      <Tip text={busyHint ?? t('chat.pluginRecommendation.mute')}>
                        <Button size="sm" variant="secondary" tone="quiet" className="w-7 px-0"
                          aria-label={muteLabel} disabled={busy !== null} onClick={() => void act(item, 'mute')}>
                          <EyeOff size={14} aria-hidden="true" />
                        </Button>
                      </Tip>
                    </>
                  )}
                </div>
                {outcome?.text && <div className="w-full text-13 text-[var(--text-secondary)]" role="status">{outcome.text}</div>}
              </li>
            );
          })}
        </ul>
      </GhostTaskCardPanel>
    </GhostTaskCardFrame>
  );
}
