import { ProviderShareInsightsSection } from './ProviderShareInsightsSection';
/**
 * 设置 → 模型供应商里「分享给我的」(受邀者)。别人分享给我的供应商与自己的供应商同在左栏，
 * 单独成组(没有分享时整组不显示)、用分享者头像标明来自谁；点开后右栏显示状态、「凭证操作不再
 * 确认」开关(只对这台电脑生效，provider-sharing.md §9 第 7 条)、可用的模型与「退出」。输入分享
 * 链接的入口在页面右上角(ProviderSharePasteButton)。
 *
 * 模型清单读分享者电脑上分享给我的那份目录(`share:<id>`)，只读：开关与排序由分享者决定。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { pluginEngineProviderIconDataUrl } from '@cindy/maker-shared/branding';
import { readProviderShareGroupSize, type ProviderShareReceived } from '@cindy/device-link';

import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import { hasProviderLogo, ProviderLogoMark } from '@/components/icons/ProviderLogoMark';
import { PluginHarnessTag } from '@/components/settings/PluginEngineProviders';
import {
  ReadOnlyProviderModelSection,
  readOnlyProviderModels,
} from '@/components/settings/ReadOnlyProviderModels';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Switch } from '@/components/ui/switch';
import { Tip } from '@/components/ui/tooltip';
import { useDeviceProviders } from '@/hooks/useDeviceProviders';
import { useRemotePluginEngines } from '@/hooks/usePluginEngines';
import { providerMonogram } from '@/lib/providerModels';
import { retryProviderShareCatalog } from '@/lib/remoteCatalogSnapshot';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { extractIpcError, mapIpcErrorToI18nKey } from '@/utils/ipcError';
import { pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines';

import { providerShareAgentDeviceId } from './providerShareFormat';
import { useProviderShareDisplayNames } from './providerShareNames';
import { useProviderShareReceived } from './providerShareStore';
import { ReceivedShareNoteButton } from './ReceivedShareNoteButton';
import { useReceivedShareNoteOwner } from './receivedShareNotes';
import { useProviderShareSource } from './providerShareSource';
import { ShareAvatar } from './ShareAvatar';
import { SharedProviderGroupStatus } from './SharedProviderGroupStatus';

type ReceivedStatus = 'active' | 'paused' | 'offline' | 'needs-update';

function receivedStatus(share: ProviderShareReceived): ReceivedStatus {
  if (share.status !== 'active') return 'paused';
  if (!share.hostOnline) return 'offline';
  return share.hostCapable ? 'active' : 'needs-update';
}

const STATUS_LABEL_KEY: Record<ReceivedStatus, string> = {
  active: 'providerShare.received.statusActive',
  paused: 'providerShare.received.statusPaused',
  offline: 'providerShare.received.hostOffline',
  'needs-update': 'providerShare.received.hostUnavailable',
};

function StatusDot({ status }: { status: ReceivedStatus }) {
  return (
    <span
      aria-hidden="true"
      className="h-1.5 w-1.5 shrink-0 rounded-full"
      style={{
        backgroundColor: status === 'active' ? 'var(--remote-status-ready)' : 'var(--border-default)',
      }}
    />
  );
}

/**
 * 左栏的「分享给我的供应商」一组；没有分享时整组不显示。被我另一台电脑的供应商组收进去的分享
 * 不再单独列出(provider-groups.md §3、§10)，正在查看的那一项保留。
 */
export function ProviderShareReceivedRailGroup({
  selectedShareId,
  onSelect,
  hiddenShareIds,
}: {
  selectedShareId: string | null;
  onSelect: (shareId: string) => void;
  hiddenShareIds?: ReadonlySet<string>;
}) {
  const { t } = useTranslation();
  // Another device's shares (cloud instance page) replace this device's list.
  const source = useProviderShareSource();
  const local = useProviderShareReceived();
  const { received: all } = source?.received ?? local;
  const received = hiddenShareIds?.size
    ? all.filter((share) => share.shareId === selectedShareId || !hiddenShareIds.has(share.shareId))
    : all;
  // 按全部分享编号，收起一部分后序号也不变。
  const names = useProviderShareDisplayNames(all, t);
  if (received.length === 0) return null;

  return (
    <div data-testid="provider-share-received" className="flex flex-col gap-0.5">
      <span
        className="truncate px-2.5 pb-1 pt-3 text-11 font-medium"
        style={{ color: 'var(--text-tertiary)' }}
      >
        {t('providerShare.received.title')}
      </span>
      {received.map((share) => {
        const status = receivedStatus(share);
        // 只写来自谁，不写分享者的电脑名(provider-sharing.md §6)。
        const owner = names.get(share.shareId) ?? '';
        const selected = selectedShareId === share.shareId;
        return (
          <Tip
            key={share.shareId}
            text={owner}
            side="right"
            contentClassName="max-w-[360px] break-words"
          >
            <button
              type="button"
              data-testid="provider-share-received-row"
              aria-current={selected}
              aria-label={`${share.providerLabel} · ${owner} · ${t(STATUS_LABEL_KEY[status])}`}
              onClick={() => onSelect(share.shareId)}
              className={cn(
                'flex w-full items-center gap-2.5 rounded-lg py-2 pl-3 pr-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring-soft)]',
                selected
                  ? 'bg-[var(--settings-menu-bg-selected)]'
                  : 'hover:bg-[var(--settings-menu-bg-hover)]',
              )}
            >
              <ShareAvatar displayName={share.owner.displayName} avatarUrl={share.owner.avatarUrl} size="sm" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span
                  className="truncate text-13 font-medium"
                  style={{
                    color: status === 'active' ? 'var(--settings-section-title)' : 'var(--text-tertiary)',
                  }}
                >
                  {share.providerLabel}
                </span>
                <span className="truncate text-11" style={{ color: 'var(--text-tertiary)' }}>
                  {owner}
                </span>
              </span>
              <StatusDot status={status} />
            </button>
          </Tip>
        );
      })}
    </div>
  );
}

/**
 * 这个分享在本机的「信任 {分享者}」偏好：null = 还没读到(开关先不可点)。保存期间保持已生效的
 * 状态，成功后再切换；避免关闭尚未落盘时把仍在生效的信任显示为关闭。失败时保留原值并提示。
 */
function useCredentialConsent(shareId: string) {
  const { t } = useTranslation();
  const [skip, setSkip] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const revision = useRef(0);
  // Trust is per device: another device's page asks that device.
  const source = useRef(useProviderShareSource());
  const command: Window['electronAPI']['providerShare']['command'] = (value) =>
    (source.current?.command ?? window.electronAPI.providerShare.command)(value);
  useEffect(() => {
    const currentRevision = ++revision.current;
    setSkip(null);
    setSaving(false);
    void command({ action: 'get-credential-consent', shareId })
      .then((view) => {
        if (revision.current === currentRevision) setSkip(view.skip === true);
      })
      .catch(() => {
        if (revision.current === currentRevision) setSkip(false);
      });
    return () => {
      revision.current += 1;
    };
  }, [shareId]);
  const update = (next: boolean) => {
    const currentRevision = revision.current;
    setSaving(true);
    void command({ action: 'set-credential-consent', shareId, skip: next })
      .then((view) => {
        if (revision.current === currentRevision) setSkip(view.skip === true);
      })
      .catch(() => {
        if (revision.current !== currentRevision) return;
        toast.error(t('providerShare.received.credentialConsent.writeFailed'));
      })
      .finally(() => {
        if (revision.current === currentRevision) setSaving(false);
      });
  };
  return { skip, saving, update };
}

export function ProviderShareReceivedCatalogRetry({ shareId }: { shareId: string }) {
  const { t } = useTranslation();
  const [retrying, setRetrying] = useState(false);
  const retry = async () => {
    setRetrying(true);
    try {
      await retryProviderShareCatalog(providerShareAgentDeviceId(shareId));
    } catch {
      // The unavailable view remains visible and allows another manual retry.
    } finally {
      setRetrying(false);
    }
  };

  return (
    <ErrorNotice
      className="m-5"
      message={t('newChat.modelSelector.remoteLoadFailed')}
      actions={(
        <Button variant="secondary" size="sm" disabled={retrying} onClick={() => void retry()}>
          {t(retrying ? 'providerShare.received.modelsLoading' : 'providerShare.received.retryModels')}
        </Button>
      )}
    />
  );
}

/** 右栏：一条分享给我的供应商。 */
export function ProviderShareReceivedDetail({ share }: { share: ProviderShareReceived }) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const [leaving, setLeaving] = useState(false);
  const credentialConsent = useCredentialConsent(share.shareId);
  const source = useProviderShareSource();
  const status = receivedStatus(share);
  const isPluginEngine = pluginEngineKeyFromProviderId(share.providerId) !== null;
  const catalogDeviceId = providerShareAgentDeviceId(share.shareId);
  const catalog = useDeviceProviders(!isPluginEngine && status === 'active' ? catalogDeviceId : undefined);
  const pluginCatalogue = useRemotePluginEngines(
    isPluginEngine && status === 'active' ? catalogDeviceId : undefined,
    true,
  );
  const provider = isPluginEngine
    ? null
    : catalog.providers.find((entry) => entry.id === share.providerId) ?? catalog.providers[0] ?? null;
  const pluginEngine = isPluginEngine
    ? pluginCatalogue.engines?.find((entry) => entry.providerId === share.providerId) ?? pluginCatalogue.engines?.[0] ?? null
    : null;

  const models = useMemo(() => {
    if (isPluginEngine) {
      if (!pluginEngine) return [];
      if (pluginEngine.models.length === 0) {
        return pluginEngine.defaultModelAllowed === false
          ? []
          : [{ id: 'default', name: t('newChat.pluginEngines.defaultModel') }];
      }
      return pluginEngine.models.map((model) => ({ id: model.id, name: model.displayName || model.id }));
    }
    return readOnlyProviderModels(provider, catalog.modelVisibilityOverrides);
  }, [isPluginEngine, pluginEngine, provider, catalog.modelVisibilityOverrides, t]);

  const leave = async () => {
    const ok = await confirm({
      title: t('providerShare.received.leaveConfirm.title', {
        name: share.owner.displayName,
        provider: share.providerLabel,
      }),
      description: t('providerShare.received.leaveConfirm.description'),
      confirmText: t('providerShare.received.leaveConfirm.confirm'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    setLeaving(true);
    try {
      await (source?.command ?? window.electronAPI.providerShare.command)({
        action: 'leave',
        memberId: share.memberId,
      });
      toast.success(
        t('providerShare.received.left', {
          name: share.owner.displayName,
          provider: share.providerLabel,
        }),
      );
    } catch (error) {
      toast.error(t(mapIpcErrorToI18nKey(error)));
    } finally {
      setLeaving(false);
    }
  };

  // 只写来自谁；分享者建了供应商组时补一句组里有几台，不写是哪几台(provider-sharing.md §6)。
  const localReceived = useProviderShareReceived();
  const { received: allReceived } = source?.received ?? localReceived;
  const noteOwner = useReceivedShareNoteOwner();
  const groupSize = readProviderShareGroupSize(provider);
  const ownerName =
    useProviderShareDisplayNames(allReceived, t).get(share.shareId) ??
    t('providerShare.received.fromOwner', { name: share.owner.displayName });
  const owner =
    groupSize !== null
      ? `${ownerName} · ${t('settings.providers.remote.groupBadge', { count: groupSize })}`
      : ownerName;
  let body: string | null = null;
  if (status === 'paused') body = t('providerShare.received.pausedNote');
  else if (status === 'offline') body = t('providerShare.received.offlineNote');
  else if (status === 'needs-update') body = t('providerShare.received.needsUpdateNote');
  else if (isPluginEngine) {
    if (pluginCatalogue.engines === null) body = t('providerShare.received.modelsLoading');
    else if (!pluginEngine) body = t('providerShare.received.modelsRefused');
    else if (models.length === 0) body = t('providerShare.received.modelsEmpty');
  } else if (catalog.error) {
    // 分享者电脑拒绝(关了远程控制 / 允许被远程调用，或那边还没加载好分享)与连不上要分开说；
    // 其余错误带上错误代码，截图就能看出卡在哪一步。
    const code = extractIpcError(new Error(catalog.error))?.code ?? null;
    body = code === 'REMOTE_AGENT_SHARE_UNAVAILABLE'
      ? t('providerShare.received.modelsRefused')
      : t('providerShare.received.modelsFailedWithCode', { code: code ?? 'UNKNOWN' });
  }
  else if (catalog.loading) body = t('providerShare.received.modelsLoading');
  else if (models.length === 0) body = t('providerShare.received.modelsEmpty');

  return (
    <div data-testid="provider-share-received-detail" className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="shrink-0 px-5 py-4">
        <div className="flex flex-wrap items-center gap-3 gap-y-2">
          <div className="flex min-w-0 flex-auto basis-[220px] items-center gap-3">
            <div
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
              style={{
                backgroundColor: 'var(--settings-integration-avatar-bg)',
                border: '1px solid var(--settings-integration-avatar-border)',
                color: 'var(--settings-integration-avatar-icon)',
              }}
            >
              {isPluginEngine ? (
                <PluginEngineIcon
                  size={18}
                  iconDataUrl={
                    pluginEngine?.iconDataUrl
                    ?? pluginEngineProviderIconDataUrl({ providerId: share.providerId, name: share.providerLabel })
                  }
                />
              ) : provider && hasProviderLogo(provider.id, provider.routing) ? (
                <ProviderLogoMark providerId={provider.id} routing={provider.routing} size={18} />
              ) : (
                <span className="text-15 font-medium leading-none">
                  {providerMonogram(share.providerLabel)}
                </span>
              )}
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span
                  className="min-w-0 truncate text-14 font-medium leading-tight"
                  style={{ color: 'var(--settings-section-title)' }}
                >
                  {share.providerLabel}
                </span>
                {isPluginEngine && (
                  <PluginHarnessTag
                    engine={{
                      ghostId: pluginEngine?.ghostId,
                      providerId: share.providerId,
                      name: share.providerLabel,
                      iconDataUrl: pluginEngine?.iconDataUrl,
                    }}
                  />
                )}
              </div>
              <span
                className="truncate text-13 leading-tight"
                style={{ color: 'var(--settings-integration-subtitle)' }}
              >
                {owner}
              </span>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2.5">
            {noteOwner.dataOwnerId && (
              <ReceivedShareNoteButton
                key={JSON.stringify([noteOwner.dataOwnerId, noteOwner.generation, share.shareId])}
                owner={noteOwner}
                shareId={share.shareId}
              />
            )}
            <span role="status" className="inline-flex items-center gap-1.5 text-12 text-[var(--text-secondary)]">
              <StatusDot status={status} />
              {t(
                status === 'active' && groupSize !== null
                  ? 'providerShare.received.groupStatus.shareActive'
                  : STATUS_LABEL_KEY[status],
              )}
            </span>
            <Button
              variant="secondary"
              size="md"
              loading={leaving}
              aria-label={t('providerShare.received.leaveAria', {
                name: share.owner.displayName,
                provider: share.providerLabel,
              })}
              onClick={() => void leave()}
            >
              {t('providerShare.received.leave')}
            </Button>
          </div>
        </div>
      </div>

      <div
        className="flex shrink-0 items-start gap-3 border-t px-5 py-3"
        style={{ borderColor: 'var(--settings-theme-card-border)' }}
      >
        <ShareAvatar displayName={share.owner.displayName} avatarUrl={share.owner.avatarUrl} size="sm" />
        <p className="min-w-0 flex-1 text-13 leading-[1.5]" style={{ color: 'var(--settings-section-desc)' }}>
          {t('providerShare.received.detailNote', { name: share.owner.displayName })}
        </p>
      </div>

      {/* 与自己供应商详情里「允许被远程调用」同一行式：左边标题与说明，右边开关。 */}
      <div
        data-testid="provider-share-credential-consent"
        className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-t px-5 py-3"
        style={{ borderColor: 'var(--settings-theme-card-border)' }}
      >
        <div className="flex min-w-[min(100%,240px)] flex-1 flex-col gap-1">
          <span className="text-13 font-medium text-[var(--text-primary)]">
            {t('providerShare.received.credentialConsent.label', { name: share.owner.displayName })}
          </span>
          <span className="text-12 leading-[1.4] text-[var(--text-tertiary)]">
            {t('providerShare.received.credentialConsent.description')}
          </span>
        </div>
        <div className="ml-auto flex shrink-0 items-center">
          <Switch
            checked={credentialConsent.skip === true}
            disabled={credentialConsent.skip === null || credentialConsent.saving}
            aria-label={t('providerShare.received.credentialConsent.ariaLabel', {
              name: share.owner.displayName,
              provider: share.providerLabel,
            })}
            onCheckedChange={(next) => credentialConsent.update(next)}
          />
        </div>
      </div>

      {status === 'active' && groupSize !== null && (
        <SharedProviderGroupStatus key={catalogDeviceId} deviceId={catalogDeviceId} providerId={share.providerId} initialSize={groupSize} />
      )}

      <ProviderShareInsightsSection key={share.shareId} share={share} />

      <div className="flex min-h-40 flex-1 flex-col">
        <ReadOnlyProviderModelSection
          title={t('providerShare.received.modelsTitle')}
          models={models}
          note={body}
          onRefresh={status === 'active'
            ? (isPluginEngine
                ? () => pluginCatalogue.refresh()
                : () => void retryProviderShareCatalog(catalogDeviceId).catch(() => undefined))
            : undefined}
          refreshing={isPluginEngine ? pluginCatalogue.engines === null && status === 'active' : catalog.loading}
          action={
            status === 'active' && !isPluginEngine && catalog.error ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void retryProviderShareCatalog(catalogDeviceId).catch(() => undefined)}
              >
                {t('providerShare.received.retryModels')}
              </Button>
            ) : null
          }
          testId="provider-share-received-models"
        />
      </div>
    </div>
  );
}
