import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MutableRefObject, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { REMOTE_RESOURCE_CHANGED_CHANNEL, parseRemoteResourceChangedPayload } from '@cindy/device-link';

import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { SettingsCard, SettingsDrawerScope, SettingsPageHeader, SettingsRow } from '@/components/ui/settings-rows';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useCompanionWallpaperSummary } from '@/hooks/useWallpaperSettings';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { extractIpcError } from '@/utils/ipcError';
import { standardSessionRoute } from '@/lib/orcaSessionIdentity';
import type { BotSettingsOp } from '../../../shared/botRemoteSettings';
import { BotPronounProvider } from './botPronounContext';
import { BotSettings } from './BotsHomeView';
import { BotSettingsTargetContext } from './botSettingsTarget';
import { RemoteBotSettings } from './RemoteBotSettings';
import { loadBotWallpaperSettings, preloadBotWallpaperSettings } from './botRoutePreload';
import { botSettingsIcons } from './botSettingsIcons';
import { companionCloudApi, useCompanionCloud } from './companionCloudStore';
import { BotConfigCopyDialog } from './BotConfigCopyDialog';
import { isCopyableBotIdentity } from './botConfigCopy';
import { companionWallpaperKey } from './companionWallpaperKey';
import { createRemoteBotSettingsTarget, type RemoteBotSettingsHandle } from './remoteBotSettingsTarget';
import { hostDeclaresBotSettings, readBotSettingsCaps } from './remoteBotSettingsClient';
import type { RemoteBot } from './remoteBotRoster';
import type { ConversationSearchJump } from '../../../shared/conversationSearchJump';
import type { BotProfile } from './botStore';
import { useRemoteControlConsentRequest } from './useRemoteControlConsentRequest';

interface Props {
  bot: RemoteBot;
  controlOff?: boolean;
  initialPage?: 'home' | 'memory' | 'capabilities' | 'model' | 'voice' | 'channels' | 'wallpaper';
  beforeCloseRef: MutableRefObject<(() => Promise<boolean>) | null>;
  onWallpaperPageChange?: (active: boolean) => void;
  onBack: () => void;
  onDeleted: () => void;
}

type Support =
  | { state: 'checking' }
  | { state: 'unsupported' }
  | { state: 'failed' }
  | { state: 'ready'; ops: ReadonlySet<BotSettingsOp> };

const REFRESH_DELAY_MS = 400;

const LazyBotWallpaperSettings = lazy(loadBotWallpaperSettings);

export function RemoteTeammateSettings(props: Props) {
  const owner = getDataOwnerGeneration();
  return <RemoteTeammateSettingsContent key={`${owner.dataOwnerId}:${owner.generation}:${props.bot.deviceId}:${props.bot.id}`} {...props} />;
}

function RemoteTeammateSettingsContent(props: Props) {
  const { bot, onWallpaperPageChange } = props;
  const { t } = useTranslation();
  const cloud = useCompanionCloud();
  const wallpaperKey = companionWallpaperKey(bot.id, bot.deviceId, cloud);
  const wallpaperSummary = useCompanionWallpaperSummary(wallpaperKey);
  const [wallpaperOpen, setWallpaperOpen] = useState(props.initialPage === 'wallpaper');
  const showWallpaper = wallpaperOpen && wallpaperKey !== null;
  const restoreWallpaperFocus = useRef(false);
  const deviceDisplayName = bot.deviceName.trim() || t('bots.cloud.unknownDevice');
  const offlineDescription = t(props.controlOff ? 'bots.cloud.homeControlOff' : 'bots.remote.offlineDescription', {
    name: bot.name, device: deviceDisplayName,
  });
  const consent = useRemoteControlConsentRequest(bot.deviceId);
  const [copyConfigOpen, setCopyConfigOpen] = useState(false);
  const canOfflineCopy = !bot.online
    && cloud.enabled
    && isCopyableBotIdentity(bot)
    && cloud.actors.some((actor) => actor.externalId === bot.id)
    && typeof companionCloudApi()?.readCompanionConfigSnapshot === 'function';
  const offlineActions = !bot.online && ((props.controlOff && consent.supported) || canOfflineCopy) ? (
    <div className="mt-3 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {props.controlOff && consent.supported ? (
          <Button
            variant="primary"
            size="md"
            compact
            type="button"
            loading={consent.pending}
            disabled={consent.pending}
            onClick={() => void consent.request(t('bots.cloud.remoteControlConsent.purpose', { name: bot.name }))}
          >
            {t('bots.cloud.remoteControlConsent.request')}
          </Button>
        ) : null}
        {canOfflineCopy ? (
          <Button
            variant="secondary"
            size="md"
            compact
            type="button"
            disabled={consent.pending}
            onClick={() => setCopyConfigOpen(true)}
          >
            {t('bots.copyConfig.toThisComputerEntry')}
          </Button>
        ) : null}
      </div>
      {consent.messageKey ? (
        <p role="status" className="text-12 text-[var(--text-secondary)]">
          {t(consent.messageKey, { name: bot.name, device: deviceDisplayName })}
        </p>
      ) : null}
    </div>
  ) : null;
  const [support, setSupport] = useState<Support>({ state: 'checking' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!bot.online || showWallpaper) return;
    let cancelled = false;
    void (async () => {
      try {
        if (!(await hostDeclaresBotSettings(bot.deviceId))) return !cancelled && setSupport({ state: 'unsupported' });
        const caps = await readBotSettingsCaps(bot.deviceId);
        if (!cancelled)
          setSupport((previous) =>
            previous.state === 'ready' && previous.ops.size === caps.ops.length && caps.ops.every((op) => previous.ops.has(op))
              ? previous
              : { state: 'ready', ops: new Set(caps.ops) });
      } catch (error) {
        if (!cancelled)
          setSupport((previous) =>
            previous.state === 'ready'
              ? previous
              : extractIpcError(error)?.code === 'UNSUPPORTED_CAPABILITY' ? { state: 'unsupported' } : { state: 'failed' });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bot.deviceId, bot.online, attempt, showWallpaper]);

  useEffect(() => {
    if (!showWallpaper) return;
    onWallpaperPageChange?.(true);
    return () => onWallpaperPageChange?.(false);
  }, [showWallpaper, onWallpaperPageChange]);

  if (showWallpaper) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-8 pt-3">
        <SettingsPageHeader
          title={t('bots.wallpaper.title')}
          onBack={() => {
            restoreWallpaperFocus.current = true;
            setWallpaperOpen(false);
          }}
          backLabel={t('bots.settingsBack')}
          backProps={{ autoFocus: true }}
        />
        <Suspense
          fallback={
            <div className="flex items-center justify-center py-8">
              <Spinner
                size={18}
                className="text-[var(--text-tertiary)]"
                role="status"
                aria-label={t('ccAgent.common.loading')}
              />
            </div>
          }
        >
          <LazyBotWallpaperSettings companionKey={wallpaperKey} />
        </Suspense>
      </div>
    );
  }

  const WallpaperIcon = botSettingsIcons.wallpaper;
  const wallpaperEntry = wallpaperKey ? (
    <SettingsDrawerScope>
      <SettingsCard className="mb-4">
        <SettingsRow
          title={t('bots.wallpaper.title')}
          lead={<WallpaperIcon size={18} className="text-[var(--text-secondary)]" aria-hidden />}
          value={wallpaperSummary.customized && wallpaperSummary.wallpaperId
            ? t(`settings.appearance.wallpaper.options.${wallpaperSummary.wallpaperId}`)
            : undefined}
          chevron
          autoFocus={restoreWallpaperFocus.current}
          onMouseEnter={preloadBotWallpaperSettings}
          onFocus={() => {
            restoreWallpaperFocus.current = false;
            preloadBotWallpaperSettings();
          }}
          onClick={() => setWallpaperOpen(true)}
        />
      </SettingsCard>
    </SettingsDrawerScope>
  ) : null;
  if (support.state === 'unsupported') {
    return (
      <RemoteBotSettings
        bot={bot}
        initialPage={props.initialPage === 'memory' || props.initialPage === 'capabilities' ? props.initialPage : undefined}
        beforeCloseRef={props.beforeCloseRef}
        onDeleted={props.onDeleted}
        wallpaperEntry={wallpaperEntry}
      />
    );
  }
  if (support.state === 'ready') {
    return (
      <RemoteSettingsPages
        {...props}
        initialPage={props.initialPage === 'wallpaper' ? 'home' : props.initialPage}
        ops={support.ops}
        offlineDescription={offlineDescription}
        wallpaperEntry={wallpaperEntry}
      />
    );
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-5 text-13 text-[var(--text-primary)]">
      {wallpaperEntry}
      {!bot.online ? (
        <div>
          <p role="status">{offlineDescription}</p>
          {offlineActions}
          <BotConfigCopyDialog
            source={canOfflineCopy
              ? { kind: 'remote', deviceId: bot.deviceId, deviceName: deviceDisplayName, botId: bot.id, name: bot.name, online: false }
              : null}
            open={copyConfigOpen}
            onOpenChange={setCopyConfigOpen}
          />
        </div>
      ) : support.state === 'failed' ? (
        <div role="alert" className="space-y-2">
          <p>{t('bots.remoteSettings.loadFailed')}</p>
          <Button variant="secondary" compact onClick={() => { setSupport({ state: 'checking' }); setAttempt((value) => value + 1); }}>{t('bots.retry')}</Button>
        </div>
      ) : (
        <Spinner size={18} />
      )}
    </div>
  );
}

function RemoteSettingsPages({
  bot, ops, initialPage: requestedPage = 'home', beforeCloseRef, onWallpaperPageChange, onBack, offlineDescription, wallpaperEntry,
}: Props & { ops: ReadonlySet<BotSettingsOp>; offlineDescription: string; wallpaperEntry: ReactNode }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const online = useRef(bot.online);
  online.current = bot.online;
  const handle = useMemo<RemoteBotSettingsHandle>(
    () => createRemoteBotSettingsTarget({ deviceId: bot.deviceId, deviceName: bot.deviceName, botId: bot.id, ops, online: () => online.current }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [bot.deviceId, bot.id, ops],
  );
  const profile = useSyncExternalStore(handle.profiles.subscribe, handle.profiles.get);
  const initialPage = requestedPage === 'home' || handle.target.pages.has(requestedPage) ? requestedPage : 'home';
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed' | 'gone'>('loading');
  const load = useCallback(() => {
    setStatus('loading');
    void (handle.profiles.get() ? handle.profiles.refresh() : handle.profiles.load()).then(
      () => setStatus('ready'),
      (error) => setStatus(extractIpcError(error)?.code === 'NOT_FOUND' ? 'gone' : 'failed'),
    );
  }, [handle]);
  useEffect(() => {
    if (bot.online) load();
  }, [handle, bot.online, load]);

  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () =>
      window.electronAPI.deviceLink.onRemotePush((push, stamp) => {
        const payload = parseRemoteResourceChangedPayload(push.payload);
        if (
          push.deviceId !== bot.deviceId ||
          push.channel !== REMOTE_RESOURCE_CHANGED_CHANNEL ||
          payload?.collectionId !== 'teammates' ||
          (payload.resourceRefs?.length && !payload.resourceRefs.some((ref) => ref.kind === 'bot' && ref.id === bot.id)) ||
          !isDeviceLinkRemotePushCurrent(push, stamp)
        )
          return;
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => handle.changed(), REFRESH_DELAY_MS);
      }),
    [bot.deviceId, bot.id, handle],
  );
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const onOpenSession = useCallback(
    (sessionId: string, searchJump?: ConversationSearchJump) => {
      navigate(standardSessionRoute(sessionId, bot.deviceId), { state: searchJump ? { searchJump } : undefined });
    },
    [bot.deviceId, navigate],
  );

  if (!profile) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto p-5 text-13 text-[var(--text-primary)]">
        {wallpaperEntry}
        {!bot.online ? (
          <p role="status">{offlineDescription}</p>
        ) : status === 'failed' || status === 'gone' ? (
          <div role="alert" className="space-y-2">
            <p>{t('bots.remoteSettings.loadFailed')}</p>
            <Button variant="secondary" compact onClick={load}>{t('bots.retry')}</Button>
          </div>
        ) : (
          <Spinner size={18} />
        )}
      </div>
    );
  }
  return (
    <BotSettingsTargetContext.Provider value={handle.target}>
      <BotPronounProvider bot={profile as BotProfile}>
        <div className="relative flex min-h-0 flex-1 flex-col">
          {!bot.online ? (
            <p role="status" className="absolute inset-x-0 bottom-0 z-raised border-t border-[var(--border-default)] bg-[var(--surface-elevated)] px-5 py-2 text-12 leading-5 text-[var(--text-secondary)]">
              {offlineDescription}
            </p>
          ) : null}
          <BotSettings
            key={`${bot.deviceId}:${bot.id}:${initialPage}`}
            initialPage={initialPage}
            beforeCloseRef={beforeCloseRef}
            onWallpaperPageChange={onWallpaperPageChange}
            bot={profile}
            onBack={onBack}
            onOpenSession={onOpenSession}
          />
        </div>
      </BotPronounProvider>
    </BotSettingsTargetContext.Provider>
  );
}
