import { Eye, EyeOff, MoreHorizontal, Pencil, Power, RotateCcw, SlidersHorizontal, Trash2 } from 'lucide-react';
import { useEffect, useId, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import type { GhostHarnessUsage } from '@cindy/plugin-protocol';
import {
  isAntigravityPluginId,
  pluginEngineHarnessIconDataUrl,
  pluginEngineHarnessName,
} from '@cindy/maker-shared/branding';

import { readInstalledGhostsSnapshot } from '@/cindy-brain/useInstalledGhosts';
import { useUninstallPlugin } from '@/features/plugin/lib/useUninstallPlugin';
import { findInstalledGhostByInstanceId } from '../../../shared/pluginIdentity';
import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import { QuotaHoverCard } from '@/components/status/QuotaHoverCard';
import { pluginEngineUsageAccount } from '@/components/status/pluginEngineUsageAccount';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Switch } from '@/components/ui/switch';
import { Tip } from '@/components/ui/tooltip';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { usePluginEngineRemoteUseSwitch } from '@/features/plugin/PluginEngineRemoteUse';
import { ProviderShareEntryButton } from '@/features/provider-share/ProviderShareEntryButton';
import { peekPluginEngineUsage, readPluginEngineUsage } from '@/hooks/pluginEngineUsage';
import { useProviderUseEntry } from '@/hooks/useProviderUseView';
import { requestPluginEnginesRefresh } from '@/hooks/usePluginEngines';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import {
  PLUGIN_ENGINE_NAME_MAX,
  type PluginEngineModel,
  type PluginEnginePrefsInput,
  type PluginEngineView,
} from '../../../shared/pluginEngines';
import { providersSettings } from './ProvidersSection.settings-search';
import { PluginModelAdvancedDialog } from './PluginModelAdvancedDialog';
import { ProviderAccountHeader } from './ProviderAccountHeader';
import { ProviderUseSection } from './ProviderUsePanel';
import { useProviderTaskHeader, type ProviderTaskUsage } from './ProviderTasksInUse';
import { SettingsTextInput } from './SettingsTextInput';
import { SubscriptionAccountsSection } from './SubscriptionAccountsSection';
import { useProvidersPageApi, type ProvidersPageApi } from './providersPageApi';
import { useProvidersPageSource } from './providersPageSource';

const AVATAR_STYLE = {
  backgroundColor: 'var(--settings-integration-avatar-bg)',
  border: '1px solid var(--settings-integration-avatar-border)',
  color: 'var(--settings-integration-avatar-icon)',
} as const;
const DIVIDER_STYLE = { borderColor: 'var(--settings-theme-card-border)' } as const;

export function pluginEngineRailGroup(engine: Pick<PluginEngineView, 'hidden' | 'suspended'>): 'active' | 'hidden' | 'suspended' {
  return engine.suspended ? 'suspended' : engine.hidden ? 'hidden' : 'active';
}

function writePluginEnginePrefs(pageApi: ProvidersPageApi, input: PluginEnginePrefsInput, errorText: string): Promise<boolean> {
  const write = pageApi.maker?.setPluginEnginePrefs;
  if (!write) {
    toast.error(errorText);
    return Promise.resolve(false);
  }
  return write(input).then(
    () => true,
    () => {
      toast.error(errorText);
      return false;
    },
  );
}

function EngineNameInput({ initialName, onChange }: { initialName: string; onChange: (name: string) => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState(initialName);
  return (
    <SettingsTextInput
      data-setting-id={providersSettings.pluginProviders.id}
      aria-label={t('settings.providers.pill.rename')}
      value={name}
      maxLength={PLUGIN_ENGINE_NAME_MAX}
      autoFocus
      onChange={(value) => {
        setName(value);
        onChange(value);
      }}
    />
  );
}

function usePluginEngineRename(): (engine: PluginEngineView) => Promise<void> {
  const pageApi = useProvidersPageApi();
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  return async (engine) => {
    const ownerGeneration = getDataOwnerGeneration();
    let name = engine.name;
    const confirmed = await confirm({
      title: t('settings.providers.pill.rename'),
      content: <EngineNameInput initialName={name} onChange={(next) => { name = next; }} />,
      confirmText: t('settings.providers.custom.save'),
      cancelText: t('settings.providers.custom.cancel'),
    });
    const next = name.trim();
    if (!confirmed || !isDataOwnerGenerationCurrent(ownerGeneration) || !next || next === engine.name) return;
    await writePluginEnginePrefs(
      pageApi,
      {
        key: engine.key,
        name: next === (engine.declaredName ?? engine.name) ? null : next,
        ownerStamp: { dataOwnerId: ownerGeneration.dataOwnerId, ownerGeneration: ownerGeneration.generation },
      },
      t('settings.providers.custom.toast.saveFailed'),
    );
  };
}

export function PluginTag({ size }: { size: 'row' | 'detail' }) {
  const { t } = useTranslation();
  return (
    <span
      data-testid="plugin-engine-provider-tag"
      className={cn(
        'shrink-0 select-none rounded-full border font-medium',
        size === 'row' ? 'px-1.5 py-px text-10' : 'flex h-[18px] items-center px-2 text-11',
      )}
      style={{ borderColor: 'var(--settings-integration-avatar-border)', color: 'var(--text-tertiary)' }}
    >
      {t('settings.providers.plugin.badge')}
    </span>
  );
}

function engineReady(engine: PluginEngineView): boolean {
  return engine.availability.state === 'available';
}

export function PluginEngineProviderRows({
  engines,
  selectedKey,
  onSelect,
}: {
  engines: readonly PluginEngineView[];
  selectedKey: string | null;
  onSelect: (key: string) => void;
}) {
  const { can } = useProvidersPageSource();
  const { t } = useTranslation();
  const rename = usePluginEngineRename();
  if (engines.length === 0) return null;
  return (
    <div data-testid="plugin-engine-providers" className="flex flex-col gap-0.5">
      {engines.map((engine) => {
        const selected = selectedKey === engine.key;
        const label = t('settings.providers.plugin.rowTip', { provider: engine.name });
        return (
          <Tip key={engine.key} text={label} side="right" contentClassName="max-w-[360px] break-words">
            <button
              type="button"
              data-testid="plugin-engine-provider-row"
              data-settings-search-action="Open the detail of a provider that a plugin offers"
              data-plugin-engine={engine.key}
              aria-current={selected}
              aria-label={label}
              onClick={() => onSelect(engine.key)}
              onDoubleClick={can('rename') ? () => void rename(engine) : undefined}
              className={cn(
                'flex w-full items-center gap-2.5 rounded-lg py-2 pl-3 pr-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring-soft)]',
                selected
                  ? 'bg-[var(--settings-menu-bg-selected)]'
                  : 'hover:bg-[var(--settings-menu-bg-hover)]',
              )}
            >
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg" style={AVATAR_STYLE}>
                <PluginEngineIcon size={14} iconDataUrl={engine.iconDataUrl} className="" />
              </span>
              <span
                className="min-w-0 flex-1 truncate text-13 font-medium"
                style={{ color: engine.suspended ? 'var(--text-tertiary)' : 'var(--settings-section-title)' }}
              >
                {engine.name}
              </span>
              <PluginTag size="row" />
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: engineReady(engine) ? 'var(--remote-status-ready)' : 'var(--border-default)' }}
              />
            </button>
          </Tip>
        );
      })}
    </div>
  );
}

function NoticeRow({ testId, text, children }: { testId: string; text: string; children?: ReactNode }) {
  return (
    <div
      data-testid={testId}
      className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t px-5 py-3 text-13"
      style={DIVIDER_STYLE}
    >
      <span className="min-w-0 flex-1" style={{ color: 'var(--text-tertiary)' }}>{text}</span>
      {children ? <div className="flex shrink-0 items-center gap-2">{children}</div> : null}
    </div>
  );
}

function RemoteAccessRow({
  engine,
  remoteControlEnabled,
  pendingShareRequests,
  onManageShare,
}: {
  engine: PluginEngineView;
  remoteControlEnabled: boolean;
  pendingShareRequests: number;
  onManageShare: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { supported, shareSupported, enabled, busy, setEnabled } = usePluginEngineRemoteUseSwitch(engine);
  const labelId = useId();
  return (
    <div
      data-testid="plugin-engine-remote-access"
      className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-t px-5 py-3"
      style={DIVIDER_STYLE}
    >
      <div className="flex min-w-[min(100%,240px)] flex-1 flex-col gap-1">
        <span id={labelId} className="text-13 font-medium text-[var(--text-primary)]">
          {t('settings.providers.detail.remoteAccess.label')}
        </span>
        <span className="text-12 leading-[1.4] text-[var(--text-tertiary)]">
          {!remoteControlEnabled ? (
            <>
              {t('settings.ghosts.detail.engineRemoteUse.remoteControlOff')}{' '}
              <button
                type="button"
                data-settings-search-action="Open the remote control settings"
                onClick={() => navigate('/settings?tab=remote-control')}
                className="rounded-sm text-[var(--text-secondary)] underline underline-offset-2 transition-colors hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                {t('providerShare.entry.openRemoteControl')}
              </button>
            </>
          ) : !supported ? (
            t('settings.ghosts.detail.engineRemoteUse.unsupported')
          ) : (
            t(shareSupported
              ? 'settings.ghosts.detail.engineRemoteUse.descriptionShareable'
              : 'settings.ghosts.detail.engineRemoteUse.description')
          )}
        </span>
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-3">
        {shareSupported ? (
          <ProviderShareEntryButton groupSize={null} pendingCount={pendingShareRequests} onOpen={onManageShare} />
        ) : null}
        <Switch
          data-setting-id={providersSettings.sharing.id}
          checked={supported && enabled}
          disabled={busy || !remoteControlEnabled || !supported}
          aria-labelledby={labelId}
          onCheckedChange={setEnabled}
        />
      </div>
    </div>
  );
}

export function PluginEngineUsage({ deviceId, engineKey }: { deviceId: string | null; engineKey: string }) {
  const { t, i18n } = useTranslation();
  const ownerForPeek = getDataOwnerGeneration();
  const targetKey = `${ownerForPeek.dataOwnerId ?? ''}:${ownerForPeek.generation}:${deviceId ?? ''}:${engineKey}`;
  const [reading, setReading] = useState<{ targetKey: string; usage: GhostHarnessUsage; now: number } | null>(() => {
    const cached = peekPluginEngineUsage(ownerForPeek, deviceId, engineKey);
    return cached ? { targetKey, usage: cached, now: Date.now() } : null;
  });
  useEffect(() => {
    const owner = getDataOwnerGeneration();
    let active = true;
    const read = () => {
      if (document.hidden) return;
      void readPluginEngineUsage(owner, deviceId, engineKey).result.then((usage) => {
        if (!active || !isDataOwnerGenerationCurrent(owner)) return;
        setReading(usage ? { targetKey, usage, now: Date.now() } : null);
      });
    };
    read();
    window.addEventListener('focus', read);
    return () => {
      active = false;
      window.removeEventListener('focus', read);
    };
  }, [deviceId, engineKey, targetKey]);
  const activeReading = reading?.targetKey === targetKey
    ? reading
    : (() => {
        const cached = peekPluginEngineUsage(ownerForPeek, deviceId, engineKey);
        return cached ? { targetKey, usage: cached, now: Date.now() } : null;
      })();
  if (!activeReading) return null;
  return (
    <div data-testid="provider-usage-module" className="shrink-0 border-t px-1 py-2" style={DIVIDER_STYLE}>
      <QuotaHoverCard
        variant="embedded"
        nowMs={activeReading.now}
        account={pluginEngineUsageAccount(activeReading.usage, {
          title: t('quotaCard.usageTitle'), now: activeReading.now, language: i18n.language, t,
        })}
      />
    </div>
  );
}

function ModelRow({
  model,
  enabled,
  busy,
  advanced,
  editable,
  triggerId,
  onOpenAdvanced,
  onToggle,
}: {
  model: PluginEngineModel;
  enabled: boolean;
  busy: boolean;
  advanced: boolean;
  editable: boolean;
  triggerId: string;
  onOpenAdvanced: () => void;
  onToggle: (enabled: boolean) => void;
}) {
  const { t } = useTranslation();
  const name = model.displayName || model.id;
  return (
    <li
      data-plugin-engine-model={model.id}
      className="group flex items-center gap-3 rounded-lg px-3 py-2 text-13 hover:bg-[var(--surface-hover)]"
      style={{ color: enabled ? 'var(--text-primary)' : 'var(--text-tertiary)' }}
    >
      <span className="min-w-0 flex-1">
        <span className="block break-words">{name}</span>
        {model.id !== name && (
          <span className="block break-all text-12 font-normal" style={{ color: 'var(--text-tertiary)' }}>
            {model.id}
          </span>
        )}
      </span>
      {editable && <Tip text={t('settings.providers.models.advanced.open')}>
        <button type="button" id={triggerId}
          data-settings-search-action="Open advanced settings for this plugin model"
          aria-label={t('settings.providers.models.advanced.openAria', { name })}
          className={cn('flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)]',
            'opacity-0 transition-opacity hover:bg-[var(--surface-hover)] focus-visible:opacity-100 group-hover:opacity-100',
            advanced && 'opacity-100')}
          onClick={onOpenAdvanced}
        >
          <SlidersHorizontal size={14} aria-hidden />
        </button>
      </Tip>}
      {editable && <Switch
        data-setting-id={providersSettings.pluginProviders.id}
        checked={enabled}
        disabled={busy}
        aria-label={t('settings.providers.plugin.modelSwitchAria', { model: name })}
        onCheckedChange={onToggle}
      />}
    </li>
  );
}

function EngineModels({ engine }: { engine: PluginEngineView }) {
  const { api: pageApi, can } = useProvidersPageSource();
  const editable = can('disable');
  const { t } = useTranslation();
  const off = engine.disabledModels ?? [];
  const total = engine.models.length + off.length;
  const triggerPrefix = useId();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const [opened, setOpened] = useState<{ owner: typeof owner; key: string; modelId: string }>();
  const [pending, setPending] = useState<{ owner: typeof owner; ids: string[] }>();
  const pendingIds = pending?.owner === owner ? pending.ids : [];
  const activeId = opened?.owner === owner && opened.key === engine.key ? opened.modelId : undefined;
  const enabledModel = engine.models.find(model => model.id === activeId);
  const currentModel = enabledModel ?? off.find(model => model.id === activeId);
  const ownerStamp = { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation };
  const triggerIdFor = (modelId: string) => [triggerPrefix, engine.key, modelId].join('-');

  function setModelEnabled(id: string, next: boolean) {
    if (!isDataOwnerGenerationCurrent(owner)) return;
    setPending(prior => ({ owner, ids: [...(prior?.owner === owner ? prior.ids : []), id] }));
    void writePluginEnginePrefs(
      pageApi,
      { key: engine.key, models: { ids: [id], disabled: !next }, ownerStamp },
      t('settings.providers.models.accessWriteFailed'),
    ).finally(() => {
      setPending(prior => prior?.owner === owner ? { owner, ids: prior.ids.filter(modelId => modelId !== id) } : prior);
    });
  }

  function renderRow(model: PluginEngineModel, enabled: boolean) {
    return (
      <ModelRow
        key={JSON.stringify([engine.key, model.id])}
        model={model}
        enabled={enabled}
        busy={pendingIds.includes(model.id)}
        advanced={activeId === model.id}
        editable={editable}
        triggerId={triggerIdFor(model.id)}
        onOpenAdvanced={() => setOpened({ owner, key: engine.key, modelId: model.id })}
        onToggle={next => setModelEnabled(model.id, next)}
      />
    );
  }

  return (
    <div className="flex flex-col border-t" style={DIVIDER_STYLE}>
      <div className="flex shrink-0 items-baseline gap-2 px-5 pb-2 pt-3">
        <span className="text-13 font-medium" style={{ color: 'var(--settings-section-title)' }}>
          {t('settings.providers.remote.modelsTitle')}
        </span>
        {total > 0 && (
          <span className="text-12 tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
            {t('settings.providers.models.modelCount', { count: engine.models.length })}
          </span>
        )}
      </div>
      {total === 0 ? (
        <p className="px-5 pb-4 text-13 leading-[1.5]" style={{ color: 'var(--text-tertiary)' }}>
          {t('settings.providers.plugin.modelsEmpty')}
        </p>
      ) : (
        <>
          <ul data-testid="plugin-engine-models" className="px-2 pb-3">
            {engine.models.map(model => renderRow(model, true))}
          </ul>
          {off.length > 0 && (
            <div role="group" aria-label={t('settings.providers.models.disabledGroup')}>
              <span className="block px-5 pb-1 text-11 font-medium text-[var(--text-tertiary)]">
                {t('settings.providers.models.disabledGroup')}
              </span>
              <ul data-testid="plugin-engine-models-off" className="px-2 pb-3">
                {off.map(model => renderRow(model, false))}
              </ul>
            </div>
          )}
        </>
      )}
      {currentModel && (
        <PluginModelAdvancedDialog
          key={currentModel.id}
          model={currentModel}
          reported={engine.reportedModelDetails?.find(details => details.modelId === currentModel.id)}
          antigravity={isAntigravityPluginId(engine.ghostId)}
          providerName={engine.name}
          customized={Object.hasOwn(engine.modelEfforts ?? {}, currentModel.id)}
          enabled={Boolean(enabledModel)}
          visibilityBusy={pendingIds.includes(currentModel.id)}
          onToggle={next => setModelEnabled(currentModel.id, next)}
          onSave={effort => {
            if (!isDataOwnerGenerationCurrent(owner)) return Promise.resolve(false);
            return writePluginEnginePrefs(pageApi, {
              key: engine.key,
              modelEffort: { id: currentModel.id, effort },
              ownerStamp,
            }, t('settings.providers.models.accessWriteFailed'));
          }}
          onClose={() => setOpened(undefined)}
          onCloseAutoFocus={event => {
            event.preventDefault();
            if (isDataOwnerGenerationCurrent(owner)) document.getElementById(triggerIdFor(currentModel.id))?.focus();
          }}
        />
      )}
    </div>
  );
}

export function PluginHarnessTag({ engine }: {
  engine: { ghostId?: string | null; providerId: string; name: string; iconDataUrl?: string };
}) {
  const harnessName = pluginEngineHarnessName(engine);
  if (harnessName === engine.name) return null;
  const harnessIconDataUrl = pluginEngineHarnessIconDataUrl(engine);
  return (
    <span
      data-testid="plugin-engine-harness-tag"
      className="inline-flex h-[18px] shrink-0 select-none items-center gap-1 rounded-full border px-2 text-11 font-medium"
      style={{ borderColor: 'var(--settings-integration-avatar-border)', color: 'var(--text-secondary)' }}
    >
      <PluginEngineIcon size={11} iconDataUrl={harnessIconDataUrl} className="text-current" />
      {harnessName}
    </span>
  );
}

export function PluginEngineProviderDetail({
  engine,
  taskUsage,
  remoteControlEnabled,
  pendingShareRequests,
  onManageShare,
}: {
  taskUsage?: ProviderTaskUsage;
  engine: PluginEngineView;
  remoteControlEnabled: boolean | null;
  pendingShareRequests: number;
  onManageShare: () => void;
}) {
  const { api: pageApi, can, target } = useProvidersPageSource();
  const { t } = useTranslation();
  const navigate = useNavigate();
  const providerUse = useProviderUseEntry(target.kind === 'local' && can('runLocation') ? engine.providerId : null);
  const rename = usePluginEngineRename();
  const visibilityError = t('settings.providers.models.visibilityWriteFailed');
  const accessError = t('settings.providers.models.accessWriteFailed');
  const uninstallPlugin = useUninstallPlugin();
  const uninstallProviderPlugin = () => {
    const ghost = findInstalledGhostByInstanceId(readInstalledGhostsSnapshot(), engine.ghostId);
    if (!ghost) {
      toast.error(t('settings.ghosts.market.errors.stateChanged'));
      return;
    }
    const marketId = ghost.publishingSource?.kind === 'public-market' ? ghost.publishingSource.pluginId : undefined;
    void uninstallPlugin(ghost, ghost.manifest.name, marketId);
  };
  const openPlugin = () => navigate(`/settings?tab=ghosts&ghost=${encodeURIComponent(engine.ghostId)}`);
  const unavailable = !engine.suspended && engine.availability.state === 'unavailable';
  useEffect(() => {
    requestPluginEnginesRefresh(engine.ghostId);
  }, [engine.ghostId]);
  const statusKey = engine.suspended
    ? 'settings.providers.pill.suspended'
    : unavailable
      ? 'newChat.pluginEngines.unavailable'
      : engine.hidden
        ? 'settings.providers.pill.hidden'
        : engineReady(engine) ? 'settings.providers.remote.statusReady' : 'settings.providers.wizard.engineState.unknown';
  const taskHeader = useProviderTaskHeader(taskUsage, { providerName: engine.name });
  const hasPrimaryMenuItems = can('rename') || can('pickerHide') || can('disable');
  return (
    <div ref={taskHeader.rootRef} data-testid="plugin-engine-provider-detail" className="flex min-h-0 flex-1 flex-col">
      <ProviderAccountHeader icon={<PluginEngineIcon size={18} iconDataUrl={engine.iconDataUrl} className=""/>} title={engine.name} titleMuted={engine.suspended} subtitle={engine.declaredName ? t('settings.providers.plugin.declaredName', { name: engine.declaredName }) : engine.description || t('settings.providers.plugin.source')} badges={<><PluginTag size="detail"/><PluginHarnessTag engine={engine}/></>}
        usageStatus={taskHeader.usageStatus}
        actions={<><span role="status" className="inline-flex shrink-0 items-center gap-1.5 text-12 text-[var(--text-secondary)]">
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: engineReady(engine) ? 'var(--remote-status-ready)' : 'var(--border-default)' }}
              />
              {t(statusKey)}
            </span>
            <Button
              data-settings-search-action="Open the plugin that offers this provider"
              variant="secondary"
              size="md"
              onClick={openPlugin}
            >
              {t('settings.providers.plugin.openPlugin')}
            </Button></>}
        overflowMenu={(collapsed) => (hasPrimaryMenuItems || can('remove') || taskHeader.menuItem(collapsed)) ? <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Tip text={t('settings.providers.detail.moreActionsAria')}>
                  <button data-provider-tasks-overflow-trigger
                    type="button"
                    data-settings-search-action="Open the action menu of a provider that a plugin offers"
                    aria-label={t('settings.providers.detail.moreActionsAria')}
                    className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-[var(--surface-hover)]"
                    style={{ color: 'var(--text-tertiary)' }}
                  >
                    <MoreHorizontal size={18} />{taskHeader.runningDot(collapsed)}
                  </button>
                </Tip>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" onCloseAutoFocus={taskHeader.onCloseAutoFocus}>
              {taskHeader.menuItem(collapsed)}
                {can('rename') && <DropdownMenuItem onClick={() => void rename(engine)}>
                  <Pencil size={18} className="mr-2.5" />
                  {t('settings.providers.pill.rename')}
                </DropdownMenuItem>}
                {can('rename') && can('resetName') && engine.declaredName ? (
                  <DropdownMenuItem
                    onClick={() => void writePluginEnginePrefs(
                      pageApi, { key: engine.key, name: null }, t('settings.providers.custom.toast.saveFailed'))}
                  >
                    <RotateCcw size={18} className="mr-2.5" />
                    {t('settings.providers.plugin.resetName')}
                  </DropdownMenuItem>
                ) : null}
                {can('pickerHide') && <DropdownMenuItem
                  onClick={() => void writePluginEnginePrefs(pageApi, { key: engine.key, hidden: !engine.hidden }, visibilityError)}
                >
                  {engine.hidden ? <Eye size={18} className="mr-2.5" /> : <EyeOff size={18} className="mr-2.5" />}
                  {t(engine.hidden ? 'settings.providers.menu.showProvider' : 'settings.providers.menu.hideProvider')}
                </DropdownMenuItem>}
                {can('disable') && <DropdownMenuItem
                  onClick={() => void writePluginEnginePrefs(pageApi, { key: engine.key, suspended: !engine.suspended }, accessError)}
                >
                  <Power size={18} className="mr-2.5" />
                  {t(engine.suspended ? 'settings.providers.menu.enableProvider' : 'settings.providers.menu.disableProvider')}
                </DropdownMenuItem>}
                {can('remove') && <>
                {(hasPrimaryMenuItems || taskHeader.menuItem(collapsed)) && <DropdownMenuSeparator />}
                <DropdownMenuItem variant="danger" onSelect={uninstallProviderPlugin}>
                  <Trash2 size={18} className="mr-2.5" />
                  {t('settings.ghosts.detail.dangerTitle')}
                </DropdownMenuItem></>}
              </DropdownMenuContent>
            </DropdownMenu> : null}
      />
      {taskHeader.dialog}

      <div
        data-testid="provider-detail-scroll"
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto overscroll-contain [&>*]:shrink-0"
      >
        {!engine.suspended && (
          <div className="border-t px-5 py-3" style={DIVIDER_STYLE}>
            <p className="text-13 leading-[1.5]" style={{ color: 'var(--settings-section-desc)' }}>
              {t(engine.accounts?.methods.length ? 'settings.providers.plugin.noteAccounts' : 'settings.providers.plugin.note')}
            </p>
          </div>
        )}
        {engine.suspended && (
          <NoticeRow testId="plugin-engine-suspended" text={t('settings.providers.plugin.suspendedBanner')}>
            {can('disable') ? <>
            {can('pickerHide') && !engine.hidden && (
              <Button
                data-settings-search-action="Hide a provider that a plugin offers instead of turning it off"
                variant="secondary"
                size="md"
                onClick={() => void writePluginEnginePrefs(pageApi, { key: engine.key, hidden: true, suspended: false }, accessError)}
              >
                {t('settings.providers.button.hideInstead')}
              </Button>
            )}
            <Button
              data-settings-search-action="Turn a provider that a plugin offers on again"
              variant="secondary"
              size="md"
              onClick={() => void writePluginEnginePrefs(pageApi, { key: engine.key, suspended: false }, accessError)}
            >
              {t('settings.providers.button.enableProvider')}
            </Button></> : null}
          </NoticeRow>
        )}
        {!engine.suspended && engine.hidden && (
          <NoticeRow testId="plugin-engine-hidden" text={t('settings.providers.plugin.hiddenBanner')}>
            {can('pickerHide') ? <Button
              data-settings-search-action="Show a provider that a plugin offers in the model picker again"
              variant="secondary"
              size="md"
              onClick={() => void writePluginEnginePrefs(pageApi, { key: engine.key, hidden: false }, visibilityError)}
            >
              {t('settings.providers.button.showProvider')}
            </Button> : null}
          </NoticeRow>
        )}
        {unavailable && (
          <NoticeRow
            testId="plugin-engine-unavailable"
            text={engine.availability.message?.trim()
              ? t('settings.providers.plugin.unavailableBannerReason', { reason: engine.availability.message.trim() })
              : t('settings.providers.plugin.unavailableBanner')}
          />
        )}
        {!engine.suspended && can('remoteAccess') && remoteControlEnabled !== null && (
          <RemoteAccessRow
            key={engine.key}
            engine={engine}
            remoteControlEnabled={remoteControlEnabled}
            pendingShareRequests={pendingShareRequests}
            onManageShare={onManageShare}
          />
        )}
        {!engine.suspended && engine.accounts && can('subscriptionAccounts') && (
          <SubscriptionAccountsSection key={`accounts:${engine.providerId}`} providerId={engine.providerId} providerName={engine.name} />
        )}
        {!engine.suspended && !engine.accounts && engine.reportsUsage && (
          <PluginEngineUsage key={`usage:${engine.key}`} deviceId={null} engineKey={engine.key} />
        )}
        {!engine.suspended && providerUse.entry && providerUse.view ? (
          <ProviderUseSection key={`use:${engine.providerId}`} entry={providerUse.entry} view={providerUse.view} />
        ) : null}
        {!engine.suspended && <EngineModels engine={engine} />}
      </div>
    </div>
  );
}
