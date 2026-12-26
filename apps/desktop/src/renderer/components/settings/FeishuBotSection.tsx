import { imBotSettings } from './ImBotSection.settings-search';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Eye, EyeOff, Trash2, Check, RefreshCw, Link } from 'lucide-react';

import { SegmentedControl } from '@/components/ui/segmented-control';
import { cn } from '@/lib/utils';
import { useFeishuBot, type FeishuBotService, type FeishuBotStatus } from '@/hooks/useFeishuBot';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Button } from '@/components/ui/button';
import { SettingsBlock, SettingsCard, SettingsRow } from '@/components/ui/settings-rows';
import { Spinner } from '@/components/ui/spinner';
import { ImConnectionError, ImReconnectButton } from './ImConnectionRecovery';
import { savedCredentialsNoteKey, shouldShowSavedCredentialsCard } from './feishuBotPresentation';
import {
  formatImDefaultRouteSummary,
  ImChannelSettingsCard,
  useImChannelSettingsSummary,
} from './ImChannelSettingsCard';
import { ImDefaultSettingsSection } from './ImDefaultSettingsSection';
import { PersonalFeishuReplySection } from './FeishuReplySettings';
import { FeishuBotNotificationSection } from './FeishuBotNotificationSection';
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
import { FeishuBotQrConfig } from './FeishuBotQrConfig';
import { FeishuCardSetupLinks } from './FeishuCardSetupLinks';

const APP_LAUNCHER_URL: Record<FeishuBotService, string> = {
  feishu: 'https://open.feishu.cn/page/launcher?from=backend_oneclick',
  lark: 'https://open.larksuite.com/page/launcher?from=backend_oneclick',
};
const FEISHU_SERVICES = ['feishu', 'lark'] as const;

const statusKey: Record<FeishuBotStatus, string> = {
  idle: 'settings.feishuBot.status.needsConfig',
  testing: 'settings.feishuBot.status.connecting',
  connected: 'settings.feishuBot.status.connected',
  reconnecting: 'settings.feishuBot.status.reconnecting',
  conflict: 'settings.feishuBot.status.conflict',
  error: 'settings.feishuBot.status.error',
};

function statusColor(s: FeishuBotStatus): string {
  switch (s) {
    case 'idle':
      return 'var(--settings-badge-needs-config)';
    case 'testing':
    case 'reconnecting':
      return 'var(--settings-badge-saved)';
    case 'connected':
      return 'var(--settings-badge-connected)';
    case 'conflict':
      return 'var(--settings-badge-saved)';
    case 'error':
      return 'var(--settings-badge-error)';
  }
}

function statusTextColor(s: FeishuBotStatus): string {
  return s === 'connected' ? 'var(--settings-badge-connected-text)' : statusColor(s);
}

function maskTail(value: string): string {
  if (value.length <= 8) return value;
  return `${value.slice(0, 8)}••••${value.slice(-4)}`;
}

export function FeishuBotSection({
  expanded,
  onToggle,
  preferredService,
  searchActivation,
}: {
  expanded: boolean;
  onToggle: () => void;
  preferredService?: FeishuBotService | null;
  searchActivation?: number;
}) {
  const controller = useFeishuBot();
  const [routeSummary, setRouteSummary] = useImChannelSettingsSummary('feishu');
  return (
    <FeishuBotSectionView
      expanded={expanded}
      onToggle={onToggle}
      preferredService={preferredService}
      searchActivation={searchActivation}
      controller={controller}
      routeSummary={routeSummary}
      defaultSettings={
        <ImDefaultSettingsSection channel="feishu" embedded onSummaryChange={setRouteSummary} />
      }
      notificationSettings={
        <>
          <ImChatSettingsCard channel="feishu" />
          <div className="h-px w-full bg-[var(--border-default)]" />
          <FeishuBotNotificationSection />
        </>
      }
    />
  );
}

export function FeishuBotSectionView({
  controller,
  services = FEISHU_SERVICES,
  canSubmit = true,
  idPrefix = '',
  canDisconnect = true,
  canReconnect = true,
  credentialEntry = 'qr',
  routeSummary,
  defaultSettings,
  connectionDetails,
  notificationSettings,
  expanded,
  onToggle,
  preferredService,
  searchActivation,
}: {
  services?: readonly FeishuBotService[];
  canSubmit?: boolean;
  idPrefix?: string;
  canDisconnect?: boolean;
  canReconnect?: boolean;
  credentialEntry?: 'qr' | 'form';
  controller: Omit<
    ReturnType<typeof useFeishuBot>,
    'lifecycleAnnouncement' | 'setLifecycleAnnouncement' | 'saveSuccess'
  >;
  routeSummary: import('./ImDefaultSettingsSection').ImDefaultSettingsSummary | null;
  defaultSettings: React.ReactNode;
  connectionDetails?: React.ReactNode;
  notificationSettings?: React.ReactNode;

  expanded: boolean;
  onToggle: () => void;
  preferredService?: FeishuBotService | null;
  searchActivation?: number;
}) {
  const {
    service,
    setService,
    appId,
    setAppId,
    appSecret,
    setAppSecret,
    status,
    errorMessage,
    hasSavedCreds,
    hasLoadedState,
    ownerOpenId,
    validationError,
    isSaving,
    isClearing,
    isReconnecting,
    save,
    reconnect,
    clear,
  } = controller;

  const [setupMode, setSetupMode] = useState<'qr' | 'manual'>('qr');
  const [showSecret, setShowSecret] = useState(false);
  const { confirm } = useConfirmDialog();
  const { t } = useTranslation();

  useEffect(() => {
    if (hasLoadedState && !hasSavedCreds && preferredService) setService(preferredService);
  }, [hasLoadedState, hasSavedCreds, preferredService, searchActivation, setService]);

  useEffect(() => {
    if (hasSavedCreds) setSetupMode('qr');
  }, [hasSavedCreds]);

  const showSavedCredentialsCard = shouldShowSavedCredentialsCard(hasSavedCreds);
  const displayStatus = isReconnecting ? 'testing' : status;
  const canSave =
    canSubmit &&
    services.includes(service) &&
    appId.trim().length > 0 &&
    appSecret.trim().length > 0 &&
    !isSaving;

  const handleClearClick = useCallback(async () => {
    const confirmed = await confirm({
      title: t('settings.feishuBot.clearConfirm.title'),
      description: t('settings.feishuBot.clearConfirm.description'),
      confirmText: t('settings.feishuBot.clearConfirm.confirm'),
      cancelText: t('settings.feishuBot.clearConfirm.cancel'),
    });
    if (!confirmed) return;
    await clear();
  }, [confirm, clear, t]);

  const openLauncher = useCallback(() => {
    window.electronAPI.openExternal?.(APP_LAUNCHER_URL[service]);
  }, [service]);

  return (
    <ImChannelSettingsCard
      id={`${idPrefix}${imBotSettings.feishu.targetId}`}
      title={t(imBotSettings.feishu.titleKey)}
      description={t('settings.feishuBot.description')}
      routeSummary={formatImDefaultRouteSummary(routeSummary, t)}
      expanded={expanded}
      onToggle={onToggle}
      status={
        <span
          className={cn(
            'inline-flex items-center gap-1.5 rounded-full',
            'px-2.5 py-1',
            'bg-[var(--settings-badge-bg)]',
            'border border-[var(--settings-badge-border)]',
            'text-11 font-medium tracking-[0.12px]',
          )}
          style={{ letterSpacing: '0.12px', color: statusTextColor(displayStatus) }}
          role="status"
          aria-live="polite"
          aria-label={t('settings.feishuBot.statusAria', { status: t(statusKey[displayStatus]) })}
        >
          <span
            className="h-1.5 w-1.5 rounded-full"
            style={{ backgroundColor: statusColor(displayStatus) }}
            aria-hidden
          />
          {t(statusKey[displayStatus])}
        </span>
      }
    >
      {showSavedCredentialsCard ? (
        <SavedCredentialsCard
          canDisconnect={canDisconnect}
          canReconnect={canReconnect}
          connectionDetails={connectionDetails}
          appId={appId}
          service={service}
          ownerOpenId={ownerOpenId}
          status={displayStatus}
          errorMessage={errorMessage}
          isClearing={isClearing}
          isReconnecting={isReconnecting}
          onReconnect={reconnect}
          onClear={handleClearClick}
        />
      ) : credentialEntry === 'form' || setupMode === 'manual' ? (
        <ManualConfig
          services={services}
          service={service}
          setService={setService}
          appId={appId}
          setAppId={setAppId}
          appSecret={appSecret}
          setAppSecret={setAppSecret}
          showSecret={showSecret}
          setShowSecret={setShowSecret}
          validationError={validationError}
          errorMessage={errorMessage}
          isSaving={isSaving}
          canSave={canSave}
          onSave={save}
          onOpenLauncher={openLauncher}
          onSwitchToQr={credentialEntry === 'qr' ? () => setSetupMode('qr') : undefined}
        />
      ) : (
        <FeishuBotQrConfig
          service={service}
          setService={setService}
          onSwitchToManual={() => setSetupMode('manual')}
        />
      )}
      <div className="h-px w-full bg-[var(--border-default)]" />
      {defaultSettings}
      {hasSavedCreds && (
        <>
          <div className="h-px w-full bg-[var(--border-default)]" />
          {notificationSettings}
        </>
      )}
    </ImChannelSettingsCard>
  );
}

function SavedCredentialsCard(props: {
  canDisconnect: boolean;
  canReconnect: boolean;
  connectionDetails?: React.ReactNode;
  appId: string;
  service: FeishuBotService;
  ownerOpenId: string | null;
  status: FeishuBotStatus;
  errorMessage: string | null;
  isClearing: boolean;
  isReconnecting: boolean;
  onReconnect: () => Promise<boolean>;
  onClear: () => void;
}) {
  const { t } = useTranslation();
  const serviceName = t(`settings.feishuBot.services.${props.service}`);
  const isConnecting =
    props.isReconnecting || props.status === 'testing' || props.status === 'reconnecting';
  const hasError =
    !props.isReconnecting && (props.status === 'error' || props.status === 'conflict');
  const reconnectButton = (
    <ImReconnectButton
      variant={props.status === 'connected' ? 'secondary' : 'primary'}
      size="sm"
      loading={props.isReconnecting}
      onReconnect={props.onReconnect}
      disabled={!props.canReconnect || props.isClearing || props.status === 'testing'}
      aria-label={t('settings.feishuBot.connected.reconnect', { service: serviceName })}
    >
      <RefreshCw size={14} />
      {t('settings.feishuBot.saved.reconnect')}
    </ImReconnectButton>
  );
  return (
    <div
      data-feishu-connection-card=""
      className={cn(
        'mt-1 flex flex-col gap-3 rounded-xl p-5',
        'border border-[var(--settings-theme-card-border)]',
        'bg-[var(--settings-theme-card-bg)]',
      )}
    >
      {hasError ? (
        <ImConnectionError
          role="status"
          message={t('settings.feishuBot.saved.errorHeading', { service: serviceName })}
          description={t(savedCredentialsNoteKey(props.status, props.errorMessage))}
          details={props.errorMessage ?? undefined}
          actions={reconnectButton}
        />
      ) : (
        <div className="flex items-start gap-3" role="status">
          <div
            className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[var(--settings-badge-border)] bg-[var(--settings-badge-bg)]"
            style={{
              color:
                props.status === 'connected'
                  ? 'var(--settings-badge-connected)'
                  : 'var(--settings-badge-saved)',
            }}
          >
            {isConnecting ? (
              <Spinner size={16} />
            ) : props.status === 'connected' ? (
              <Check size={16} />
            ) : (
              <Link size={16} />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <div className="text-13 font-medium text-[var(--settings-section-title)]">
                {t(
                  isConnecting
                    ? 'settings.feishuBot.status.connecting'
                    : props.status === 'connected'
                      ? 'settings.feishuBot.connected.heading'
                      : 'settings.feishuBot.saved.heading',
                  { service: serviceName },
                )}
              </div>
            </div>
            <div className="mt-1 text-12 leading-[1.6] text-[var(--settings-section-desc)]">
              {t(savedCredentialsNoteKey(props.isReconnecting ? 'testing' : props.status))}
            </div>
          </div>
        </div>
      )}
      {props.connectionDetails ?? (
        <div className="grid gap-2 text-12 text-[var(--settings-section-desc)]">
          <div className="flex justify-between gap-4">
            <span>{t('settings.feishuBot.connected.serviceLabel')}</span>
            <span className="font-medium text-[var(--settings-section-title)]">{serviceName}</span>
          </div>
          <div className="flex justify-between gap-4">
            <span>{t('settings.feishuBot.connected.appIdLabel')}</span>
            <span className="font-medium text-[var(--settings-section-title)]">
              {maskTail(props.appId)}
            </span>
          </div>
          <div className="flex justify-between gap-4">
            <span>{t('settings.feishuBot.connected.ownerLabel')}</span>
            <span className="font-medium text-[var(--settings-section-title)]">
              {props.ownerOpenId
                ? maskTail(props.ownerOpenId)
                : t('settings.feishuBot.connected.ownerWaiting')}
            </span>
          </div>
        </div>
      )}
      <FeishuCardSetupLinks service={props.service} appId={props.appId} />
      <div className="flex flex-wrap items-center gap-2 pt-1">
        {!hasError && reconnectButton}
        <Button data-settings-search-action="Clear the failed bot connection"
          tone="quiet"
          size="sm"
          loading={props.isClearing}
          type="button"
          onClick={props.onClear}
          disabled={!props.canDisconnect || props.isClearing || props.isReconnecting}
        >
          <Trash2 size={13} />
          {t('settings.feishuBot.connected.clear')}
        </Button>
      </div>
    </div>
  );
}

function ManualConfig(props: {
  services: readonly FeishuBotService[];
  service: FeishuBotService;
  setService: (service: FeishuBotService) => void;
  appId: string;
  setAppId: (v: string) => void;
  appSecret: string;
  setAppSecret: (v: string) => void;
  showSecret: boolean;
  setShowSecret: (v: boolean) => void;
  validationError: string | null;
  errorMessage: string | null;
  isSaving: boolean;
  canSave: boolean;
  onSave: () => Promise<boolean>;
  onOpenLauncher: () => void;
  onSwitchToQr?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-3">
      <fieldset className="flex flex-col gap-2">
        <legend
          className="text-12 font-medium text-[var(--settings-section-desc)]"
          style={{ letterSpacing: '0.12px' }}
        >
          {t('settings.feishuBot.serviceLabel')}
        </legend>
        <SegmentedControl data-setting-id={imBotSettings.feishu.id}
          aria-label={t('settings.feishuBot.serviceAria')}
          value={props.service}
          onValueChange={props.setService}
          options={props.services.map((service) => ({
            value: service,
            label: t(`settings.feishuBot.services.${service}`),
          }))}
          fullWidth
          density="lg"
        />
      </fieldset>

      <label
        className="text-12 font-medium text-[var(--settings-section-desc)]"
        style={{ letterSpacing: '0.12px' }}
      >
        {t('settings.feishuBot.appIdLabel')}
      </label>
      <input data-setting-id={imBotSettings.feishu.id}
        type="text"
        aria-label={t('settings.feishuBot.appIdLabel')}
        value={props.appId}
        onChange={(e) => props.setAppId(e.target.value)}
        placeholder={t('settings.feishuBot.appIdPlaceholder')}
        spellCheck={false}
        autoComplete="off"
        className={cn(
          'h-[42px] w-full rounded-full pl-3.5 pr-3.5',
          'bg-[var(--settings-input-bg)] border border-[var(--settings-input-border)]',
          'text-13 text-[var(--settings-input-text)] placeholder:text-[var(--settings-input-placeholder)]',
          'outline-none transition-colors focus:border-[var(--settings-input-border-focus)]',
        )}
        style={{ userSelect: 'text', WebkitUserSelect: 'text' }}
      />

      <label
        className="text-12 font-medium text-[var(--settings-section-desc)]"
        style={{ letterSpacing: '0.12px' }}
      >
        {t('settings.feishuBot.appSecretLabel')}
      </label>
      <div className="relative">
        <input data-setting-id={imBotSettings.feishu.id}
          type={props.showSecret ? 'text' : 'password'}
          aria-label={t('settings.feishuBot.appSecretLabel')}
          value={props.appSecret}
          onChange={(e) => props.setAppSecret(e.target.value)}
          placeholder={t('settings.feishuBot.appSecretPlaceholder')}
          spellCheck={false}
          autoComplete="off"
          className={cn(
            'h-[42px] w-full rounded-full pl-3.5 pr-10',
            'bg-[var(--settings-input-bg)] border border-[var(--settings-input-border)]',
            'text-13 text-[var(--settings-input-text)] placeholder:text-[var(--settings-input-placeholder)]',
            'outline-none transition-colors focus:border-[var(--settings-input-border-focus)]',
          )}
          style={{ userSelect: 'text', WebkitUserSelect: 'text' }}
        />
        <button data-settings-search-action="Reveal or conceal the entered secret"
          type="button"
          onClick={() => props.setShowSecret(!props.showSecret)}
          className="absolute right-[14px] top-1/2 -translate-y-1/2 text-[var(--settings-eye-icon)] transition-colors hover:text-[var(--settings-eye-icon-hover)]"
          aria-label={
            props.showSecret
              ? t('settings.feishuBot.hideSecret')
              : t('settings.feishuBot.showSecret')
          }
        >
          {props.showSecret ? <Eye size={18} /> : <EyeOff size={18} />}
        </button>
      </div>

      <FeishuCardSetupLinks service={props.service} appId={props.appId} manual />

      <div className="flex min-h-[18px] items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          {props.validationError ? (
            <p className="text-12 text-[var(--settings-error-text)]" role="alert">
              {props.validationError}
            </p>
          ) : props.errorMessage ? (
            <p className="text-12 text-[var(--settings-error-text)]" role="alert">
              {props.errorMessage}
            </p>
          ) : (
            <p
              className="text-12 text-[var(--settings-source-meta)]"
              style={{ letterSpacing: '0.12px' }}
            >
              <button data-settings-search-action="Open the bot setup guide"
                type="button"
                onClick={props.onOpenLauncher}
                className="cursor-pointer bg-transparent p-0 font-medium text-[var(--settings-source-link)] underline decoration-[var(--settings-source-link)] decoration-1 underline-offset-2"
              >
                {t('settings.feishuBot.createLink', {
                  service: t(`settings.feishuBot.services.${props.service}`),
                })}
              </button>
              <span>{t('settings.feishuBot.createLinkSuffix')}</span>
            </p>
          )}
        </div>
      </div>

      <Button data-settings-search-action="Save the bot connection form"
        variant="cta"
        size="lg"
        loading={props.isSaving}
        type="button"
        onClick={props.onSave}
        disabled={!props.canSave}
        className="w-full"
      >
        {t('settings.feishuBot.bind')}
      </Button>
      {props.onSwitchToQr ? (
        <div className="flex justify-center pt-1">
          <button
            type="button"
            disabled={props.isSaving}
            data-settings-search-action="Return to Feishu / Lark QR onboarding"
            onClick={props.onSwitchToQr}
            className="cursor-pointer bg-transparent p-0 text-12 font-medium text-[var(--settings-source-link)] underline decoration-[var(--settings-source-link)] decoration-1 underline-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('settings.feishuBot.qr.switchToQr')}
          </button>
        </div>
      ) : null}
    </div>
  );
}

const statusTone: Record<FeishuBotStatus, ImBotStatusTone> = {
  idle: 'off',
  testing: 'progress',
  connected: 'connected',
  reconnecting: 'progress',
  conflict: 'attention',
  error: 'error',
};

export function useFeishuListStatus(): { configured: boolean; tone: ImBotStatusTone; labelKey: string } {
  const { status, hasSavedCreds, isReconnecting } = useFeishuBot();
  const display = isReconnecting ? 'testing' : status;
  return { configured: hasSavedCreds, tone: statusTone[display], labelKey: statusKey[display] };
}

export function FeishuBotSettings({
  preferredService,
  searchActivation,
}: {
  preferredService?: FeishuBotService | null;
  searchActivation?: number;
}) {
  const {
    service,
    setService,
    appId,
    setAppId,
    appSecret,
    setAppSecret,
    status,
    errorMessage,
    hasSavedCreds,
    hasLoadedState,
    ownerOpenId,
    validationError,
    isSaving,
    isClearing,
    isReconnecting,
    save,
    reconnect,
    clear,
  } = useFeishuBot();

  const [setupMode, setSetupMode] = useState<'qr' | 'manual'>('qr');
  const [showSecret, setShowSecret] = useState(false);
  const nav = useImBotNav();
  const replyTarget = useImReplyTarget('feishu');
  const toCompanion = replyTarget.supported && !!replyTarget.companionBotId;
  const { confirm } = useConfirmDialog();
  const { t } = useTranslation();
  const name = t('settings.imBot.apps.feishu');

  useEffect(() => {
    if (hasLoadedState && !hasSavedCreds && preferredService) setService(preferredService);
  }, [hasLoadedState, hasSavedCreds, preferredService, searchActivation, setService]);

  useEffect(() => {
    if (hasSavedCreds) setSetupMode('qr');
  }, [hasSavedCreds]);

  useEffect(() => {
    if (hasSavedCreds && nav.page === 'setup') nav.open('personal');
  }, [hasSavedCreds, nav]);

  const displayStatus = isReconnecting ? 'testing' : status;
  const canSave = appId.trim().length > 0 && appSecret.trim().length > 0 && !isSaving;

  const handleClearClick = useCallback(async () => {
    const confirmed = await confirm({
      title: t('settings.feishuBot.clearConfirm.title'),
      description: t('settings.feishuBot.clearConfirm.description'),
      confirmText: t('settings.feishuBot.clearConfirm.confirm'),
      cancelText: t('settings.feishuBot.clearConfirm.cancel'),
    });
    if (!confirmed) return;
    await clear();
  }, [confirm, clear, t]);

  const openLauncher = useCallback(() => {
    window.electronAPI.openExternal?.(APP_LAUNCHER_URL[service]);
  }, [service]);

  const setupConfig = setupMode === 'manual' ? (
    <ManualConfig
      services={FEISHU_SERVICES}
      service={service}
      setService={setService}
      appId={appId}
      setAppId={setAppId}
      appSecret={appSecret}
      setAppSecret={setAppSecret}
      showSecret={showSecret}
      setShowSecret={setShowSecret}
      validationError={validationError}
      errorMessage={errorMessage}
      isSaving={isSaving}
      canSave={canSave}
      onSave={save}
      onOpenLauncher={openLauncher}
      onSwitchToQr={() => setSetupMode('qr')}
    />
  ) : (
    <FeishuBotQrConfig
      service={service}
      setService={setService}
      onSwitchToManual={() => setSetupMode('manual')}
    />
  );

  switch (nav.page) {
    case 'groupPermission':
      return (
        <ImBotSubPage title={t('settings.imBot.rows.groupPermission')} description={name}>
          <ImBotBlockCard><ImDefaultSettingsSection channel="feishu" variant="group-permission" /></ImBotBlockCard>
        </ImBotSubPage>
      );
    case 'notifications':
      return (
        <ImBotSubPage title={t('settings.imBot.rows.notifications')} description={name}>
          <PersonalFeishuReplySection />
          <FeishuBotNotificationSection />
        </ImBotSubPage>
      );
    case 'setup':
      return (
        <ImBotSubPage title={t('settings.imBot.ways.personalSetupTitle')} description={t('settings.feishuBot.description')}>
          <ImBotBlockCard>{setupConfig}</ImBotBlockCard>
        </ImBotSubPage>
      );
  }

  if (!shouldShowSavedCredentialsCard(hasSavedCreds)) {
    return (
      <ImBotPersonalWay id={imBotSettings.feishu.targetId}>
        <ImBotBlockCard>{setupConfig}</ImBotBlockCard>
      </ImBotPersonalWay>
    );
  }

  const serviceName = t(`settings.feishuBot.services.${service}`);
  const hasError = !isReconnecting && (displayStatus === 'error' || displayStatus === 'conflict');
  return (
    <ImPersonalBotLayout
      id={imBotSettings.feishu.targetId}
      toCompanion={toCompanion}
      receive={<ImReplyTargetField target={replyTarget} setting="feishu" />}
      defaults={<ImBotDefaultsCard channel="feishu" appName={name} settingId={imBotSettings.feishu.id} />}
      chats={(
        <div id={imBotSettings.feishuGroups.targetId} className="scroll-mt-4">
          <ImChatSettingsCard channel="feishu" companionId={replyTarget.companionBotId} />
        </div>
      )}
      more={(
        <>
          {toCompanion ? null : (
            <SettingsRow title={t('settings.imBot.rows.groupPermission')} hint={t('settings.imBot.rows.groupPermissionHint')}
              chevron onClick={() => nav.open('groupPermission')} />
          )}
          <SettingsRow title={t('settings.imBot.rows.notifications')} chevron onClick={() => nav.open('notifications')} />
        </>
      )}
      connection={(
        <SettingsCard data-feishu-connection-card="">
          <SettingsRow
            wrap
            title={`${serviceName} · ${maskTail(appId)}`}
            hint={<ImBotStatusText tone={statusTone[displayStatus]}>
              {[t(statusKey[displayStatus]), ownerOpenId
                ? t('settings.imBot.rows.ownerId', { id: maskTail(ownerOpenId) })
                : t('settings.feishuBot.connected.ownerWaiting')].join(' · ')}
            </ImBotStatusText>}
            trailing={
              <ImReconnectButton
                variant="secondary"
                size="sm"
                loading={isReconnecting}
                onReconnect={reconnect}
                disabled={isClearing || displayStatus === 'testing'}
                aria-label={t('settings.feishuBot.connected.reconnect', { service: serviceName })}
              >
                <RefreshCw size={14} />
                {t('settings.feishuBot.saved.reconnect')}
              </ImReconnectButton>
            }
          />
          {hasError ? (
            <SettingsBlock>
              <ImConnectionError
                role="status"
                message={t('settings.feishuBot.saved.errorHeading', { service: serviceName })}
                description={t(savedCredentialsNoteKey(displayStatus, errorMessage))}
                details={errorMessage ?? undefined}
              />
            </SettingsBlock>
          ) : null}
          <SettingsBlock>
            <FeishuCardSetupLinks service={service} appId={appId} />
          </SettingsBlock>
          <SettingsRow data-settings-search-action="Clear the failed bot connection" danger title={t('settings.imBot.rows.unbind')}
            disabled={isClearing || isReconnecting} onClick={() => void handleClearClick()} />
        </SettingsCard>
      )}
    />
  );
}
