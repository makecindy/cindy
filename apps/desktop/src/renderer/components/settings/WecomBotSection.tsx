import { imBotSettings } from './ImBotSection.settings-search';
import { Button } from '@/components/ui/button';
import { ImConnectionError, ImReconnectButton } from './ImConnectionRecovery';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Eye, EyeOff, RefreshCw, Send, Trash2 } from 'lucide-react';

import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { SettingsBlock, SettingsCard, SettingsRow } from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import { useWecomBot } from '@/hooks/useWecomBot';
import { useWecomGroupNotificationSettings } from '@/hooks/useWecomGroupNotificationSettings';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import {
  formatImDefaultRouteSummary,
  ImChannelSettingsCard,
  useImChannelSettingsSummary,
} from './ImChannelSettingsCard';
import { ImDefaultSettingsSection } from './ImDefaultSettingsSection';
import { ImLifecycleAnnouncementSection } from './ImLifecycleAnnouncementSection';
import {
  ImBotBlockCard,
  ImBotPersonalWay,
  ImBotStatusText,
  ImBotSubPage,
  ImPersonalBotLayout,
  useImBotNav,
  type ImBotStatusTone,
} from './ImBotPageParts';
import { ImChatSettingsCard } from './ImChatSettingsSection';
import { ImBotDefaultsCard } from './ImChannelProjectRows';
import { ImReplyTargetField, useImReplyTarget } from './ImReplyTargetField';
import { WecomBotQrConfig } from './WecomBotQrConfig';

const WECOM_ADMIN_CONSOLE_URL = 'https://work.weixin.qq.com/wework_admin/frame#apps';

function maskTail(value: string): string {
  if (value.length <= 8) return value;
  return `${value.slice(0, 8)}••••${value.slice(-4)}`;
}

const STATUS_KEY: Record<WecomBotTransportStatus['kind'], string> = {
  idle: 'settings.wecomBot.status.needsConfig',
  connecting: 'settings.wecomBot.status.connecting',
  connected: 'settings.wecomBot.status.connected',
  conflict: 'settings.wecomBot.status.conflict',
  error: 'settings.wecomBot.status.error',
};

function statusColor(status: WecomBotTransportStatus): string {
  switch (status.kind) {
    case 'idle':
      return 'var(--settings-badge-needs-config)';
    case 'connecting':
    case 'conflict':
      return 'var(--settings-badge-saved)';
    case 'connected':
      return 'var(--settings-badge-connected)';
    case 'error':
      return 'var(--settings-badge-error)';
  }
}

const fieldClassName = cn(
  'h-[42px] w-full rounded-full px-3.5',
  'border border-[var(--settings-input-border)] bg-[var(--settings-input-bg)]',
  'text-13 text-[var(--settings-input-text)] placeholder:text-[var(--settings-input-placeholder)]',
  'outline-none transition-colors focus:border-[var(--settings-input-border-focus)]',
);

export function WecomBotSection({
  expanded,
  onToggle,
}: {
  expanded: boolean;
  onToggle: () => void;
}) {
  const controller = useWecomBot();
  const [routeSummary, setRouteSummary] = useImChannelSettingsSummary('wecom');
  // The card body unmounts while collapsed; state read here and the unsaved URL outlive it.
  const wecomGroup = useWecomGroupNotificationSettings();
  const webhookDraft = useState('');
  return (
    <WecomBotSectionView
      expanded={expanded}
      onToggle={onToggle}
      controller={controller}
      routeSummary={routeSummary}
      defaultSettings={
        <ImDefaultSettingsSection channel="wecom" embedded onSummaryChange={setRouteSummary} />
      }
      notificationSettings={
        <WecomGroupNotificationSectionView wecomGroup={wecomGroup} webhookDraft={webhookDraft} />
      }
    />
  );
}

export function WecomBotSectionView({
  controller,
  idPrefix = '',
  canDisconnect = true,
  routeSummary,
  defaultSettings,
  connectionDetails,
  notificationSettings,
  expanded,
  onToggle,
}: {
  idPrefix?: string;
  canDisconnect?: boolean;
  controller: Omit<
    ReturnType<typeof useWecomBot>,
    'lifecycleAnnouncement' | 'setLifecycleAnnouncement' | 'isReconnecting' | 'savedBotId' | 'hasSavedCreds'
  > & { hasSavedCreds?: boolean };
  routeSummary: import('./ImDefaultSettingsSection').ImDefaultSettingsSummary | null;
  defaultSettings: React.ReactNode;
  connectionDetails?: React.ReactNode;
  notificationSettings?: React.ReactNode;

  expanded: boolean;
  onToggle: () => void;
}) {
  const {
    botId,
    hasSavedCreds = Boolean(botId.trim()),
    setBotId,
    secret,
    setSecret,
    ownerUserId,
    status,
    validationError,
    isSaving,
    isDisconnecting,
    canConnect,
    canReconnect,
    connect,
    reconnect,
    disconnect,
  } = controller;
  const [showSecret, setShowSecret] = useState(false);
  const { confirm } = useConfirmDialog();
  const { t } = useTranslation();

  const handleDisconnect = useCallback(async () => {
    const approved = await confirm({
      title: t('settings.wecomBot.disconnectConfirm.title'),
      description: t('settings.wecomBot.disconnectConfirm.description'),
      confirmText: t('settings.wecomBot.disconnectConfirm.confirm'),
      cancelText: t('settings.wecomBot.disconnectConfirm.cancel'),
    });
    if (approved) await disconnect();
  }, [confirm, disconnect, t]);

  return (
    <ImChannelSettingsCard
      id={`${idPrefix}${imBotSettings.wecom.targetId}`}
      title={t(imBotSettings.wecom.titleKey)}
      description={t('settings.wecomBot.description')}
      routeSummary={formatImDefaultRouteSummary(routeSummary, t)}
      expanded={expanded}
      onToggle={onToggle}
      status={
        <span
          className={cn(
            'inline-flex items-center gap-1.5 rounded-full',
            'border border-[var(--settings-badge-border)] bg-[var(--settings-badge-bg)]',
            'px-2.5 py-1 text-11 font-medium',
          )}
          style={{
            color:
              status.kind === 'connected'
                ? 'var(--settings-badge-connected-text)'
                : statusColor(status),
          }}
          role="status"
          aria-live="polite"
        >
          <span
            className="h-1.5 w-1.5 rounded-full"
            style={{ backgroundColor: statusColor(status) }}
            aria-hidden
          />
          {t(STATUS_KEY[status.kind])}
        </span>
      }
    >
      {defaultSettings}
      <div className="h-px w-full bg-[var(--border-default)]" />

      {status.kind === 'connected' ? (
        <div
          className={cn(
            'flex flex-col gap-3 rounded-xl p-5',
            'border border-[var(--settings-theme-card-border)]',
            'bg-[var(--settings-theme-card-bg)]',
          )}
        >
          <div className="flex items-start gap-3">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[var(--settings-badge-border)] bg-[var(--settings-badge-bg)] text-[var(--settings-badge-connected)]">
              <Check size={16} />
            </span>
            <div>
              <div className="text-13 font-medium text-[var(--settings-section-title)]">
                {t('settings.wecomBot.connected.heading')}
              </div>
              {connectionDetails ?? (
                <div className="mt-1 text-12 leading-[1.6] text-[var(--settings-section-desc)]">
                  {ownerUserId
                    ? t('settings.wecomBot.connected.ownerBound', { ownerUserId })
                    : t('settings.wecomBot.connected.awaitingOwner')}
                </div>
              )}
            </div>
          </div>
          <Button data-setting-id={imBotSettings.wecom.id}
            variant="secondary"
            size="lg"
            loading={isDisconnecting}
            type="button"
            onClick={() => void handleDisconnect()}
            disabled={!canDisconnect || isDisconnecting}
          >
            <Trash2 size={13} />
            {t('settings.wecomBot.disconnect')}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-12 leading-[1.6] text-[var(--settings-section-desc)]">
            {t('settings.wecomBot.setupHint')}
          </p>
          <label className="text-12 font-medium text-[var(--settings-section-desc)]">
            {t('settings.wecomBot.botIdLabel')}
          </label>
          <input data-setting-id={imBotSettings.wecom.id}
            type="text"
            aria-label={t('settings.wecomBot.botIdLabel')}
            value={botId}
            onChange={(event) => setBotId(event.target.value)}
            placeholder={t('settings.wecomBot.botIdPlaceholder')}
            spellCheck={false}
            autoComplete="off"
            className={fieldClassName}
          />
          <label className="text-12 font-medium text-[var(--settings-section-desc)]">
            {t('settings.wecomBot.secretLabel')}
          </label>
          <div className="relative">
            <input data-setting-id={imBotSettings.wecom.id}
              type={showSecret ? 'text' : 'password'}
              aria-label={t('settings.wecomBot.secretLabel')}
              value={secret}
              onChange={(event) => setSecret(event.target.value)}
              placeholder={t('settings.wecomBot.secretPlaceholder')}
              spellCheck={false}
              autoComplete="new-password"
              className={cn(fieldClassName, 'pr-10')}
            />
            <button data-setting-id={imBotSettings.wecom.id}
              type="button"
              onClick={() => setShowSecret((shown) => !shown)}
              className="absolute right-[14px] top-1/2 -translate-y-1/2 text-[var(--settings-eye-icon)] hover:text-[var(--settings-eye-icon-hover)]"
              aria-label={
                showSecret ? t('settings.wecomBot.hideSecret') : t('settings.wecomBot.showSecret')
              }
            >
              {showSecret ? <Eye size={18} /> : <EyeOff size={18} />}
            </button>
          </div>
          {validationError ? (
            <p className="text-12 text-[var(--settings-error-text)]" role="alert">
              {validationError}
            </p>
          ) : status.kind === 'error' ? (
            <ImConnectionError details={status.reason} />
          ) : (
            <p className="text-12 text-[var(--settings-source-meta)]">
              {t('settings.wecomBot.ownerHint')}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {hasSavedCreds && !secret.trim() ? (
              <ImReconnectButton
                variant="cta"
                size="lg"
                compact
                loading={isSaving || status.kind === 'connecting'}
                onReconnect={reconnect}
                disabled={!canReconnect}
                className="flex-1"
              >
                {t('settings.wecomBot.reconnect')}
              </ImReconnectButton>
            ) : (
              <Button data-setting-id={imBotSettings.wecom.id}
                variant="cta"
                size="lg"
                compact
                loading={isSaving || status.kind === 'connecting'}
                type="button"
                onClick={() => void connect()}
                disabled={!canConnect}
                className="flex-1"
              >
                {t('settings.wecomBot.connect')}
              </Button>
            )}
            {hasSavedCreds ? (
              <Button data-setting-id={imBotSettings.wecom.id}
                variant="secondary"
                size="lg"
                compact
                loading={isDisconnecting}
                type="button"
                onClick={() => void handleDisconnect()}
                disabled={!canDisconnect || isDisconnecting}
                className="flex-1"
              >
                <Trash2 size={13} />
                {t('settings.wecomBot.disconnect')}
              </Button>
            ) : null}
          </div>
        </div>
      )}
      <div className="h-px w-full bg-[var(--border-default)]" />
      {notificationSettings}
    </ImChannelSettingsCard>
  );
}

/** Shared group-webhook control; the cloud surface supplies a target-scoped controller. */
export function WecomGroupNotificationSectionView({
  wecomGroup,
  webhookDraft,
  hint,
}: {
  wecomGroup: ReturnType<typeof useWecomGroupNotificationSettings>;
  /** Draft owned by a host that remounts this view (e.g. after a cloud list reload). */
  webhookDraft?: [string, (next: string) => void];
  /** Replaces the unconfigured hint, e.g. to name the instance that stores the URL. */
  hint?: string;
}) {
  const { t } = useTranslation();
  const localDraft = useState('');
  const [webhookUrl, setWebhookUrl] = webhookDraft ?? localDraft;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <p
            className="text-13 font-medium text-[var(--settings-section-sublabel)]"
            style={{ letterSpacing: '0.12px' }}
          >
            {t('settings.notifications.wecomGroupLabel')}
          </p>
          <p className="text-12 leading-[1.4] text-[var(--text-secondary)]">
            {wecomGroup.configured
              ? t('settings.notifications.wecomGroupConfiguredHint', {
                  maskedKey: wecomGroup.maskedKey,
                })
              : (hint ?? t('settings.notifications.wecomGroupHint'))}
          </p>
        </div>
        <Switch data-setting-id={imBotSettings.wecom.id}
          checked={wecomGroup.enabled && wecomGroup.configured}
          onCheckedChange={(next) => {
            void wecomGroup
              .setEnabled(next)
              .catch(() => toast.error(t('settings.notifications.wecomGroupToggleFailed')));
          }}
          disabled={!wecomGroup.configured || wecomGroup.busy}
          aria-label={t('settings.notifications.wecomGroupAria')}
        />
      </div>

      {wecomGroup.configured ? (
        <div className="flex flex-wrap gap-2">
          <Button data-setting-id={imBotSettings.wecom.id}
            variant="secondary"
            size="lg"
            compact
            loading={wecomGroup.busy}
            type="button"
            disabled={wecomGroup.busy}
            onClick={() => {
              void wecomGroup
                .test(t('settings.notifications.wecomGroupTestMessage'))
                .then(() => toast.success(t('settings.notifications.wecomGroupTestSuccess')))
                .catch(() => toast.error(t('settings.notifications.wecomGroupTestFailed')));
            }}
            className="flex-1"
          >
            <Send size={13} />
            {t('settings.notifications.wecomGroupTest')}
          </Button>
          <Button data-setting-id={imBotSettings.wecom.id}
            variant="secondary"
            size="lg"
            compact
            type="button"
            disabled={wecomGroup.busy}
            onClick={() => {
              void wecomGroup
                .clear()
                .then(() => toast.success(t('settings.notifications.wecomGroupCleared')))
                .catch(() => toast.error(t('settings.notifications.wecomGroupClearFailed')));
            }}
            className="flex-1"
          >
            <Trash2 size={13} />
            {t('settings.notifications.wecomGroupClear')}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <input data-setting-id={imBotSettings.wecom.id}
            type="password"
            value={webhookUrl}
            onChange={(event) => setWebhookUrl(event.target.value)}
            placeholder={t('settings.notifications.wecomGroupPlaceholder')}
            autoComplete="new-password"
            spellCheck={false}
            aria-label={t('settings.notifications.wecomGroupLabel')}
            className={cn(
              'h-[42px] w-full rounded-full px-3.5',
              'border border-[var(--settings-input-border)]',
              'bg-[var(--settings-input-bg)] text-13 text-[var(--settings-input-text)]',
              'placeholder:text-[var(--settings-input-placeholder)] outline-none',
              'focus:border-[var(--settings-input-border-focus)]',
            )}
          />
          <Button data-setting-id={imBotSettings.wecom.id}
            variant="cta"
            size="lg"
            loading={wecomGroup.busy}
            type="button"
            disabled={wecomGroup.busy || !webhookUrl.trim()}
            onClick={() => {
              void wecomGroup
                .saveAndTest(webhookUrl.trim(), t('settings.notifications.wecomGroupTestMessage'))
                .then(() => {
                  setWebhookUrl('');
                  toast.success(t('settings.notifications.wecomGroupSaveSuccess'));
                })
                .catch(() => toast.error(t('settings.notifications.wecomGroupSaveFailed')));
            }}
          >
            <Send size={14} />
            {t('settings.notifications.wecomGroupSaveAndTest')}
          </Button>
        </div>
      )}
    </div>
  );
}

const STATUS_TONE: Record<WecomBotTransportStatus['kind'], ImBotStatusTone> = {
  idle: 'off',
  connecting: 'progress',
  connected: 'connected',
  conflict: 'attention',
  error: 'error',
};

export function useWecomListStatus(): { configured: boolean; tone: ImBotStatusTone; labelKey: string } {
  const { status, botId, isReconnecting } = useWecomBot();
  const displayKind = isReconnecting ? 'connecting' : status.kind;
  return {
    configured: Boolean(botId.trim()) || status.kind !== 'idle',
    tone: STATUS_TONE[displayKind],
    labelKey: STATUS_KEY[displayKind],
  };
}

/** 设置 → IM 机器人 → 企业微信。支持一键扫码创建与手动填写 Bot ID / Secret; 群通知(Webhook)与机器人连接相互独立。 */
export function WecomBotSettings() {
  const bot = useWecomBot();
  const {
    ownerUserId,
    status,
    hasSavedCreds,
    isDisconnecting,
    isReconnecting,
    reconnect,
    disconnect,
    lifecycleAnnouncement,
    setLifecycleAnnouncement,
  } = bot;
  const [setupMode, setSetupMode] = useState<'qr' | 'manual'>('qr');
  const nav = useImBotNav();
  const replyTarget = useImReplyTarget('wecom');
  const toCompanion = replyTarget.supported && !!replyTarget.companionBotId;
  const wecomGroup = useWecomGroupNotificationSettings();
  const { confirm } = useConfirmDialog();
  const { t } = useTranslation();
  const name = t('settings.imBot.apps.wecom');

  const handleDisconnect = useCallback(async () => {
    const approved = await confirm({
      title: t('settings.wecomBot.disconnectConfirm.title'),
      description: t('settings.wecomBot.disconnectConfirm.description'),
      confirmText: t('settings.wecomBot.disconnectConfirm.confirm'),
      cancelText: t('settings.wecomBot.disconnectConfirm.cancel'),
    });
    if (approved) await disconnect();
  }, [confirm, disconnect, t]);

  // 扫码或手动保存凭证后进入个人机器人设置页（即使仍在连接中也保持可管理/重连）。
  useEffect(() => {
    if (hasSavedCreds && nav.page === 'setup') nav.open('personal');
  }, [hasSavedCreds, nav]);

  if (nav.page === 'notifications') {
    return (
      <ImBotSubPage title={t('settings.imBot.rows.notifications')} description={name}>
        <ImLifecycleAnnouncementSection
          label={t('settings.wecomBot.lifecycleAnnouncement.label')}
          cellLabel={t('settings.wecomBot.lifecycleAnnouncement.cellLabel')}
          hint={t('settings.wecomBot.lifecycleAnnouncement.hint')}
          checked={lifecycleAnnouncement}
          onCheckedChange={setLifecycleAnnouncement}
        />
      </ImBotSubPage>
    );
  }

  if (nav.page === 'groupNotify') {
    return (
      <ImBotSubPage title={t('settings.notifications.wecomGroupLabel')} description={name}>
        <ImBotBlockCard><WecomGroupNotificationSectionView wecomGroup={wecomGroup} /></ImBotBlockCard>
      </ImBotSubPage>
    );
  }

  const groupNotifyRow = (
    <SettingsRow
      title={t('settings.notifications.wecomGroupLabel')}
      value={t(wecomGroup.configured && wecomGroup.enabled ? 'settings.imBot.rows.on' : 'settings.imBot.rows.off')}
      chevron
      onClick={() => nav.open('groupNotify')}
    />
  );

  if (!hasSavedCreds) {
    return (
      <ImBotPersonalWay id={imBotSettings.wecom.targetId}>
        <ImBotBlockCard>
          {setupMode === 'qr' ? (
            <WecomBotQrConfig onSwitchToManual={() => setSetupMode('manual')} />
          ) : (
            <WecomSetupForm
              bot={bot}
              onDisconnect={handleDisconnect}
              onSwitchToQr={() => setSetupMode('qr')}
            />
          )}
        </ImBotBlockCard>
        <SettingsCard>{groupNotifyRow}</SettingsCard>
      </ImBotPersonalWay>
    );
  }

  const displayKind = isReconnecting ? 'connecting' : status.kind;
  const hasError = !isReconnecting && (displayKind === 'error' || displayKind === 'conflict');

  return (
    <ImPersonalBotLayout
      id={imBotSettings.wecom.targetId}
      toCompanion={toCompanion}
      receive={<ImReplyTargetField target={replyTarget} setting="wecom" />}
      defaults={<ImBotDefaultsCard channel="wecom" appName={name} settingId={imBotSettings.wecom.id} />}
      chats={<ImChatSettingsCard channel="wecom" />}
      more={(
        <>
          <SettingsRow
            title={t('settings.imBot.rows.notifications')}
            chevron
            onClick={() => nav.open('notifications')}
          />
          {groupNotifyRow}
        </>
      )}
      connection={(
        <SettingsCard data-wecom-connection-card="">
          <SettingsRow
            wrap
            title={maskTail(bot.savedBotId)}
            hint={<ImBotStatusText tone={STATUS_TONE[displayKind]}>
              {[t(STATUS_KEY[displayKind]), ownerUserId
                ? t('settings.wecomBot.connected.ownerBound', { ownerUserId })
                : t('settings.wecomBot.connected.awaitingOwner')].join(' · ')}
            </ImBotStatusText>}
            trailing={
              <ImReconnectButton
                variant="secondary"
                size="sm"
                loading={isReconnecting}
                onReconnect={reconnect}
                disabled={isDisconnecting || displayKind === 'connecting'}
                aria-label={t('settings.wecomBot.saved.reconnect')}
              >
                <RefreshCw size={14} />
                {t('settings.wecomBot.saved.reconnect')}
              </ImReconnectButton>
            }
          />
          {hasError ? (
            <SettingsBlock>
              <ImConnectionError
                role="status"
                message={t('settings.wecomBot.saved.errorHeading')}
                description={t(
                  displayKind === 'conflict'
                    ? 'settings.wecomBot.saved.conflictNote'
                    : 'settings.wecomBot.saved.errorNote',
                )}
                details={status.kind === 'error' ? status.reason : undefined}
              />
            </SettingsBlock>
          ) : null}
          <SettingsRow data-setting-id={imBotSettings.wecom.id} danger title={t('settings.imBot.rows.unbind')}
            disabled={isDisconnecting || isReconnecting} onClick={() => void handleDisconnect()} />
        </SettingsCard>
      )}
    />
  );
}

function WecomSetupForm({
  bot,
  onDisconnect,
  onSwitchToQr,
}: {
  bot: ReturnType<typeof useWecomBot>;
  onDisconnect: () => Promise<void>;
  onSwitchToQr?: () => void;
}) {
  const { botId, hasSavedCreds, setBotId, secret, setSecret, status, validationError, isSaving, isReconnecting, isDisconnecting, canConnect, canReconnect, connect, reconnect } = bot;
  const [showSecret, setShowSecret] = useState(false);
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-3">
      <p className="text-12 leading-[1.6] text-[var(--settings-section-desc)]">
        {t('settings.wecomBot.setupHint')}{' '}
        <button
          type="button"
          data-settings-search-action="Open the WeCom admin console in the browser"
          onClick={() => void window.electronAPI.openExternal?.(WECOM_ADMIN_CONSOLE_URL)}
          className="cursor-pointer bg-transparent p-0 font-medium text-[var(--settings-source-link)] underline decoration-[var(--settings-source-link)] decoration-1 underline-offset-2"
        >
          {t('settings.wecomBot.qr.openConsole')}
        </button>
      </p>
      <label className="text-12 font-medium text-[var(--settings-section-desc)]">{t('settings.wecomBot.botIdLabel')}</label>
      <input data-setting-id={imBotSettings.wecom.id}
        type="text"
        aria-label={t('settings.wecomBot.botIdLabel')}
        value={botId}
        onChange={(event) => setBotId(event.target.value)}
        placeholder={t('settings.wecomBot.botIdPlaceholder')}
        spellCheck={false}
        autoComplete="off"
        className={fieldClassName}
      />
      <label className="text-12 font-medium text-[var(--settings-section-desc)]">{t('settings.wecomBot.secretLabel')}</label>
      <div className="relative">
        <input data-setting-id={imBotSettings.wecom.id}
          type={showSecret ? 'text' : 'password'}
          aria-label={t('settings.wecomBot.secretLabel')}
          value={secret}
          onChange={(event) => setSecret(event.target.value)}
          placeholder={t('settings.wecomBot.secretPlaceholder')}
          spellCheck={false}
          autoComplete="new-password"
          className={cn(fieldClassName, 'pr-10')}
        />
        <button data-setting-id={imBotSettings.wecom.id}
          type="button"
          onClick={() => setShowSecret((shown) => !shown)}
          className="absolute right-[14px] top-1/2 -translate-y-1/2 text-[var(--settings-eye-icon)] hover:text-[var(--settings-eye-icon-hover)]"
          aria-label={showSecret ? t('settings.wecomBot.hideSecret') : t('settings.wecomBot.showSecret')}
        >
          {showSecret ? <Eye size={18} /> : <EyeOff size={18} />}
        </button>
      </div>
      {validationError ? (
        <p className="text-12 text-[var(--settings-error-text)]" role="alert">{validationError}</p>
      ) : status.kind === 'error' ? (
        <ImConnectionError details={status.reason} />
      ) : (
        <p className="text-12 text-[var(--settings-source-meta)]">{t('settings.wecomBot.ownerHint')}</p>
      )}
      <div className="flex flex-wrap gap-2">
        {hasSavedCreds && !secret.trim() ? (
          <ImReconnectButton variant="cta" size="lg" compact loading={isReconnecting || status.kind === 'connecting'}
            onReconnect={reconnect} disabled={!canReconnect} className="flex-1">
            {t('settings.wecomBot.reconnect')}
          </ImReconnectButton>
        ) : (
          <Button data-setting-id={imBotSettings.wecom.id} variant="cta" size="lg" compact loading={isSaving || status.kind === 'connecting'}
            type="button" onClick={() => void connect()} disabled={!canConnect} className="flex-1">
            {t('settings.wecomBot.connect')}
          </Button>
        )}
        {hasSavedCreds ? (
          <Button data-setting-id={imBotSettings.wecom.id} variant="secondary" size="lg" compact loading={isDisconnecting}
            type="button" onClick={() => void onDisconnect()} disabled={isDisconnecting} className="flex-1">
            <Trash2 size={13} />
            {t('settings.wecomBot.disconnect')}
          </Button>
        ) : null}
      </div>
      {onSwitchToQr ? (
        <div className="flex justify-center pt-1">
          <button
            type="button"
            data-settings-search-action="Return to WeCom QR onboarding"
            onClick={onSwitchToQr}
            className="cursor-pointer bg-transparent p-0 text-12 font-medium text-[var(--settings-source-link)] underline decoration-[var(--settings-source-link)] decoration-1 underline-offset-2"
          >
            {t('settings.wecomBot.qr.switchToQr')}
          </button>
        </div>
      ) : null}
    </div>
  );
}
