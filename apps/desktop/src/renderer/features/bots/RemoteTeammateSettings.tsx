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
import { useCompanionCloud } from './companionCloudStore';
import { companionWallpaperKey } from './companionWallpaperKey';
import { createRemoteBotSettingsTarget, type RemoteBotSettingsHandle } from './remoteBotSettingsTarget';
import { hostDeclaresBotSettings, readBotSettingsCaps } from './remoteBotSettingsClient';
import type { RemoteBot } from './remoteBotRoster';
import type { ConversationSearchJump } from '../../../shared/conversationSearchJump';
import type { BotProfile } from './botStore';

interface Props {
  bot: RemoteBot;
  /** The home is online but cannot be controlled; this never makes it callable. */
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

/** Re-read trailing edge: a chat full of replies changes the teammate row constantly. */
const REFRESH_DELAY_MS = 400;

const LazyBotWallpaperSettings = lazy(loadBotWallpaperSettings);

/**
 * Teammate settings for a teammate on another computer. The pages are the local ones (`BotSettings`);
 * their reads and writes run on the teammate's computer. A computer that predates the settings host
 * keeps the generic form page.
 */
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
  const offlineDescription = t(props.controlOff ? 'bots.cloud.homeControlOff' : 'bots.remote.offlineDescription', {
    name: bot.name, device: bot.deviceName.trim() || t('bots.cloud.unknownDevice'),
  });
  const [support, setSupport] = useState<Support>({ state: 'checking' });
  const [attempt, setAttempt] = useState(0);
  // Probe while the computer is reachable; going offline keeps what was already learned.
  useEffect(() => {
    if (!bot.online || showWallpaper) return;
    let cancelled = false;
    void (async () => {
      try {
        if (!(await hostDeclaresBotSettings(bot.deviceId))) return !cancelled && setSupport({ state: 'unsupported' });
        const caps = await readBotSettingsCaps(bot.deviceId);
        // Reconnecting re-probes; an unchanged answer keeps the open pages (and their drafts) as they are.
        if (!cancelled)
          setSupport((previous) =>
            previous.state === 'ready' && previous.ops.size === caps.ops.length && caps.ops.every((op) => previous.ops.has(op))
              ? previous
              : { state: 'ready', ops: new Set(caps.ops) });
      } catch (error) {
        // An older host rejects the unknown action; anything else is a failed read the person can retry.
        // Pages that are already open are never taken away by a failed re-probe.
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

  // This entry is usable before the host advertises capabilities or returns a profile.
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
        <p role="status">{offlineDescription}</p>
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
    // The computer's display name is not identity: renaming it must not reload the open pages.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [bot.deviceId, bot.id, ops],
  );
  const profile = useSyncExternalStore(handle.profiles.subscribe, handle.profiles.get);
  // A page this computer cannot serve falls back to the settings home.
  const initialPage = requestedPage === 'home' || handle.target.pages.has(requestedPage) ? requestedPage : 'home';
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed' | 'gone'>('loading');
  const load = useCallback(() => {
    setStatus('loading');
    // A profile already on screen is re-read (and yields to a write in flight), never replaced blindly.
    void (handle.profiles.get() ? handle.profiles.refresh() : handle.profiles.load()).then(
      () => setStatus('ready'),
      (error) => setStatus(extractIpcError(error)?.code === 'NOT_FOUND' ? 'gone' : 'failed'),
    );
  }, [handle]);
  useEffect(() => {
    if (bot.online) load();
    // Reload on (re)connect; a profile that was already read stays on screen while offline.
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
        {/* The pages sit exactly where the local ones do; the offline note floats over their bottom edge so neither its appearance nor its absence moves anything. */}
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
