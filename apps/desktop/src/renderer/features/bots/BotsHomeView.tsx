import { BotRosterLoadError } from './BotRosterLoadError';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { BotProfileSourceField } from './BotProfileSourceField';
import { BOT_PROFILE_SOURCE_MAX_LENGTH } from '../../../shared/botProfileSources';
import { shouldShowOpenPathError } from '../../../shared/openPathResult';
import { ConnectProviderCard } from '@/components/onboarding/ConnectProviderCard';
import { useProviderOnboarding } from '@/hooks/useProviderOnboarding';
import { lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { MainViewHistoryContext } from '@/contexts/MainViewHistoryContext';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerIdCurrent } from '@/contexts/dataOwnerGeneration';
import { BotPortraitPicker } from './BotPortraitPicker';
import { botSettingsIcons } from './botSettingsIcons';
import {
  ArrowLeft,
  Bot,
  Camera,
  ChevronRight,
  FolderOpen,
} from 'lucide-react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useBotTranslation } from './botPronounContext';

import { Spinner } from '@/components/ui/spinner';
import { useProviders } from '@/hooks/useProviders';
import { useAvailableAgents } from '@/hooks/useAvailableAgents';
import { useSelectableDevices } from '@/hooks/useControllableDevices';
import { usePluginEngines } from '@/hooks/usePluginEngines';
import { isPluginEngineSelectable } from '@/lib/pluginEngineSelection';
import type { MakerVendor } from '@/lib/ccAgent.types';
import * as sessionService from '@/lib/sessionService';
import type { ConversationSearchJump } from '../../../shared/conversationSearchJump';
import { useRegisterContentHeader } from '../feature-context';
import {
  canonicalBotSessionId,
  hasLoadedBotProfiles,
  setCanonicalBotSession,
  updateBotProfile,
  useBotProfiles,
  useBotProfilesLoadState,
  getEffectiveBotModelChain,
  subscribeBotGlobalModel,
  type BotCapabilities,
  type BotProfile,
} from './botStore';
import { useBotSettingsTarget } from './useBotSettingsTarget';
import { capabilitiesWithModelChain, createBuddyModelSaveQueue, displayedModelChain, followsDefaultModel } from './botModelChainPatch';
import { BotRosterView } from './BotRosterView';
import { BotAvatar } from './BotAvatar';
import { BotBasicProfileFields } from './BotBasicProfileFields';
import { normalizeBotName } from '../../../shared/botCreation';
import {
  botEntryTarget,
  botOpenRoute,
  createBotCanonicalSessionWithRetry,
  shouldDeferCanonicalBotSessionNavigation,
  withBotCanonicalSessionReadTimeout,
} from './botNavigation';
import { useCompanionCloud } from './companionCloudStore';
import { cloudCompanionAt, withoutShadowedBots } from './companionCloudPresentation';
import { BotHomeComputerSetting } from './BotHomeComputerSetting';
import { CindyMergeSetting } from './CindyMergeSetting';
import { BotLifecycleSettings } from './BotLifecycleSettings';
import { BotInvitationWelcome } from './BotInvitationWelcome';
import { BotModelChainEditor } from './BotModelChainEditor';
import { useProviderShareAgentDevices } from '@/features/provider-share/useProviderShareAgentDevices';
import { BotCapabilitySettings } from './BotCapabilitySettings';
import { BotMemorySettings } from './BotMemorySettings';
import {
  botSettingsChanges,
  normalizeBotSettingsPayload,
  reconcileBotSettingsDraft,
  type BotSettingsPayload,
} from './botSettingsAutosave';
import { useBotSettingsAutosave } from './useBotSettingsAutosave';
import { BotSettingsSaveStatus } from './BotSettingsSaveStatus';
import { BotProjectRepositorySettings } from './BotProjectRepositorySettings';
import { SettingsBlock, SettingsCard } from '@/components/ui/settings-rows';
import { BotWorkspaceLocationSettings } from './BotWorkspaceLocationSettings';
import { companionWallpaperKey } from './companionWallpaperKey';
import { useCompanionWallpaperSummary } from '@/hooks/useWallpaperSettings';
import {
  createCachedModuleLoader,
  loadBotWallpaperSettings,
  preloadBotWallpaperSettings,
} from './botRoutePreload';

// 重型设置子页（IM/Hook 渠道、实时语音、壁纸库、项目、自动化）仅在点入对应子页时加载，
// 避免首次进入 /bots 或打开设置抽屉首页就同步解析数百 KB 依赖；行悬停/聚焦时预取以消除切换等待。
const botChannelsPageLoader = createCachedModuleLoader(() =>
  import('./BotChannelsPage').then(({ BotChannelsPage }) => ({ default: BotChannelsPage })),
);
const companionVoiceSettingsLoader = createCachedModuleLoader(() =>
  import('./voice/CompanionVoiceSettings').then(({ CompanionVoiceSettings }) => ({
    default: CompanionVoiceSettings,
  })),
);
const botProjectsSettingsLoader = createCachedModuleLoader(() =>
  import('./BotProjectsSettings').then(({ BotProjectsSettings }) => ({
    default: BotProjectsSettings,
  })),
);
const botAutomationsSettingsLoader = createCachedModuleLoader(() =>
  import('./BotAutomationsSettings').then(({ BotAutomationsSettings }) => ({
    default: BotAutomationsSettings,
  })),
);

const LazyBotChannelsPage = lazy(botChannelsPageLoader.load);
const LazyCompanionVoiceSettings = lazy(companionVoiceSettingsLoader.load);
const LazyBotWallpaperSettings = lazy(loadBotWallpaperSettings);
const LazyBotProjectsSettings = lazy(botProjectsSettingsLoader.load);
const LazyBotAutomationsSettings = lazy(botAutomationsSettingsLoader.load);

function preloadBotSettingsSubpage(page: string) {
  switch (page) {
    case 'channels':
      botChannelsPageLoader.preload();
      break;
    case 'voice':
      companionVoiceSettingsLoader.preload();
      break;
    case 'wallpaper':
      preloadBotWallpaperSettings();
      break;
    case 'projects':
      botProjectsSettingsLoader.preload();
      break;
    case 'automations':
      botAutomationsSettingsLoader.preload();
      break;
    default:
      break;
  }
}

function BotSettingsSubpageFallback() {
  const { t } = useBotTranslation();
  return (
    <div className="flex items-center justify-center py-8">
      <Spinner
        size={18}
        className="text-[var(--text-tertiary)]"
        role="status"
        aria-label={t('ccAgent.common.loading')}
      />
    </div>
  );
}

const DAY_MS = 24 * 60 * 60 * 1_000;

/**
 * 「今天加入 / 3 天前加入」。
 *
 * 口语相对时长，不是「加入 N 天」——这一行是给「TA 跟了我多久」一个人类回答，不是
 * 一个计数。这里只保留对长期伙伴有意义的天／月／年档位：一个伙伴是几分钟前加入
 * 没有意义。拿不到 createdAt 就不显示，不编。
 */
export function botJoinedRelativeKey(
  createdAt: number,
  now: number,
): { key: string; n: number } | null {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return null;
  const days = Math.floor((now - createdAt) / DAY_MS);
  if (days <= 0) return { key: 'bots.joined.today', n: 0 };
  if (days === 1) return { key: 'bots.joined.yesterday', n: 1 };
  if (days < 30) return { key: 'bots.joined.days', n: days };
  const months = Math.floor(days / 30);
  if (months < 12) return { key: 'bots.joined.months', n: months };
  return { key: 'bots.joined.years', n: Math.floor(days / 365) };
}

/** Exported for unit tests covering the unified settings page and autosave behavior. */
export function BotSettings({
  bot,
  onBack,
  onOpenSession,
  beforeCloseRef,
  onWallpaperPageChange,
  initialPage = 'home',
}: {
  initialPage?: 'home' | 'memory' | 'capabilities' | 'model' | 'voice' | 'channels' | 'automations' | 'wallpaper';
  bot: BotProfile;
  beforeCloseRef?: { current: (() => Promise<boolean>) | null };
  onWallpaperPageChange?: (active: boolean) => void;
  onBack: () => void;
  onOpenSession: (sessionId: string, searchJump?: ConversationSearchJump) => void;
}) {
  const { t } = useBotTranslation();
  const { confirm } = useConfirmDialog();
  const navigate = useNavigate();
  // The computer these pages read from and write to: this one, or the teammate's own computer.
  const target = useBotSettingsTarget();
  const isRemote = target.kind === 'remote';
  const cloud = useCompanionCloud();
  const [name, setName] = useState(bot.name);
  const [description, setDescription] = useState(bot.description);
  const profiles = target.useRoster();
  // Same identity rule as creation and the host: NFKC, trimmed, case-insensitive.
  const nameTaken = !!name.trim() && profiles.some((other) => other.id !== bot.id && other.status !== 'archived'
    && normalizeBotName(other.name) === normalizeBotName(name));
  const [portraitRetryFailed, setPortraitRetryFailed] = useState(false);
  const [identitySource, setIdentitySource] = useState(bot.identitySource ?? '');
  const [userContextSource, setUserContextSource] = useState(bot.userContextSource ?? '');
  const [avatar, setAvatar] = useState(bot.avatar);
  const [avatarColor, setAvatarColor] = useState(bot.avatarColor);
  const [selectedSkills, setSelectedSkills] = useState<string[]>(bot.skills);
  const [capabilities, setCapabilities] = useState<BotCapabilities>(bot.capabilities);
  // Live defaults are display state, not form edits: refreshing them must not
  // dirty autosave or overwrite a model override / pending text edits.
  const hiddenVendors = target.useHiddenVendors();
  const defaultModelChain = target.useDefaultModelChain();
  const shownModelChain = displayedModelChain(capabilities, defaultModelChain);
  const [page, setPage] = useState<
    | 'home'
    | 'profile'
    | 'personality'
    | 'wallpaper'
    | 'model'
    | 'voice'
    | 'capabilities'
    | 'channels'
    | 'history'
    | 'advanced'
    | 'memory'
    | 'projects'
    | 'automations'
  >(initialPage);
  const wallpaperKey = companionWallpaperKey(bot.id, target.deviceId, cloud);
  const wallpaperSummary = useCompanionWallpaperSummary(wallpaperKey);
  useEffect(() => {
    onWallpaperPageChange?.(page === 'wallpaper');
    return () => {
      onWallpaperPageChange?.(false);
    };
  }, [page, onWallpaperPageChange]);
  const voiceLeaveRef = useRef<(() => Promise<boolean>) | null>(null);
  const memoryLeaveRef = useRef<(() => Promise<boolean>) | null>(null);
  const memoryBackRef = useRef<(() => Promise<boolean>) | null>(null);
  const capabilityBackRef = useRef<(() => Promise<boolean>) | null>(null);
  const capabilityLeaveRef = useRef<(() => Promise<boolean>) | null>(null);
  const pageTitle =
    page === 'projects' ? t('bots.projects.title') : page === 'automations' ? t('bots.automations.title') : page === 'voice'
      ? t('bots.voiceMode.settingsTitle')
      : page === 'wallpaper'
        ? t('bots.wallpaper.title')
      : page === 'channels'
        ? t('bots.channels.title')
        : page === 'memory'
          ? t('bots.memory.title')
          : page === 'model'
            ? t('bots.settingsTabs.model')
            : page === 'history'
              ? t('bots.historySearch.title')
              : page === 'advanced'
                ? t('bots.homeFolder.title')
                : page === 'capabilities'
                  ? t('bots.capabilities.title')
                  : page === 'personality'
                    ? t('bots.profile.personality')
                    : t('bots.profile.title');
  const [folderError, setFolderError] = useState<string | null>(null);
  const avatarInFlight = useRef(false);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [avatarError, setAvatarError] = useState(false);
  // 只在切到另一个 Bot 时重灌表单。自动保存下 `bot` 每次落库(以及失败回滚)都会
  // 换一个新对象,若仍按对象身份重灌,用户在提交在途期间敲的字会被服务端快照盖掉,
  // 失败回滚时更会把刚改的内容整批还原 —— 那是比「忘记点保存」更严重的丢字。
  // 页面挂载期间本地 state 才是编辑权威;`bot.channels` / `bot.sessions` 等非表单
  // 字段仍直接读 prop,保持实时。
  const botIdentityRef = useRef(bot.id);
  const reconciledBotRef = useRef(bot);
  const savingProfileRef = useRef(false);
  const saveOwner = useRef(getDataOwnerGeneration()).current;
  const savedSettingsRef = useRef(
    normalizeBotSettingsPayload(
      {
        name,
        description,
        identitySource,
        userContextSource,
        avatar,
        avatarColor,
        capabilities,
        skills: selectedSkills,
      },
      bot.name,
    ),
  );
  const commitProfile = useCallback(
    async (payload: BotSettingsPayload, modelSelection = false) => {
      // A detached trailing save still belongs to the account that opened this
      // page. Never let a late completion dispatch it into the next account.
      if (!isDataOwnerIdCurrent(saveOwner)) throw new Error('Settings owner changed');
      const operationOwner = getDataOwnerGeneration();
      savingProfileRef.current = true;
      try {
        await target.profile.update(bot.id, {
          ...botSettingsChanges(savedSettingsRef.current, payload, true, modelSelection),
          ...(modelSelection ? { acceptModelSelection: true } : {}),
        });
        if (!isDataOwnerGenerationCurrent(operationOwner)) throw new Error('Settings owner changed');
        savedSettingsRef.current = payload;
      } finally {
        savingProfileRef.current = false;
      }
    },
    [bot.id, target, saveOwner],
  );

  const autosave = useBotSettingsAutosave({
    draft: {
      name,
      description,
      identitySource,
      userContextSource,
      avatar,
      avatarColor,
      capabilities,
      skills: selectedSkills,
    },
    // The last confirmed save, which a cleared field keeps (the prop can lag behind it).
    fallbackName: savedSettingsRef.current.name,
    // 归档 bot 的设置页是只读的(不渲染任何表单字段),自动保存不得为它引入写入。
    enabled: bot.status !== 'archived',
    baseline: savedSettingsRef,
    commit: commitProfile,
  });

  const sourceTooLong = (identitySource.trim().length > BOT_PROFILE_SOURCE_MAX_LENGTH
      && identitySource.trim() !== savedSettingsRef.current.identitySource)
    || (userContextSource.trim().length > BOT_PROFILE_SOURCE_MAX_LENGTH
      && userContextSource.trim() !== savedSettingsRef.current.userContextSource);
  const canLeave = useCallback(async () => {
    if (avatarInFlight.current) return false;
    await autosave.flush();
    if (autosave.isDirty()) {
      if (!sourceTooLong) return false;
      const discard = await confirm({
        title: t('bots.memory.unsavedTitle'),
        description: t('bots.remoteSettings.leaveDescription'),
        confirmText: t('bots.memory.discard'),
        cancelText: t('bots.memory.continueEditing'),
      });
      if (!discard) return false;
      const saved = savedSettingsRef.current;
      autosave.discard();
      setName(saved.name);
      setDescription(saved.description);
      setIdentitySource(saved.identitySource);
      setUserContextSource(saved.userContextSource);
      setAvatar(saved.avatar);
      setAvatarColor(saved.avatarColor);
      setSelectedSkills(saved.skills);
      setCapabilities(saved.capabilities);
    }
    if (!((await voiceLeaveRef.current?.()) ?? true)) return false;
    if (!((await memoryLeaveRef.current?.()) ?? true)) return false;
    return (await capabilityLeaveRef.current?.()) ?? true;
  }, [autosave.flush, autosave.isDirty, autosave.discard, sourceTooLong, confirm, t]);
  useEffect(() => {
    if (!beforeCloseRef) return;
    beforeCloseRef.current = canLeave;
    return () => {
      beforeCloseRef.current = null;
    };
  }, [beforeCloseRef, canLeave]);
  // Opening a page unmounts the row that had focus; move it to the page's back
  // button, and back to the originating row on return.
  const pageBackButtonRef = useRef<HTMLButtonElement>(null);
  const settingsRowRefs = useRef(new Map<string, HTMLButtonElement>());
  const returnFocusRowRef = useRef<string | null>(null);
  const pageFocusPendingRef = useRef(false);
  const showPage = (next: typeof page) => {
    if (page === 'home' && next !== 'home') returnFocusRowRef.current = next;
    pageFocusPendingRef.current = true;
    setPage(next);
  };
  useEffect(() => {
    if (!pageFocusPendingRef.current) return;
    pageFocusPendingRef.current = false;
    if (page !== 'home') pageBackButtonRef.current?.focus();
    else if (returnFocusRowRef.current)
      settingsRowRefs.current.get(returnFocusRowRef.current)?.focus();
  }, [page]);
  const go = (next: typeof page) => {
    if (!autosave.isDirty() && !memoryLeaveRef.current && !voiceLeaveRef.current && !capabilityLeaveRef.current) {
      showPage(next);
      return;
    }
    void canLeave().then((allowed) => {
      if (allowed) showPage(next);
    });
  };
  useEffect(() => {
    // Store props include optimistic writes and rollback. Reconcile only after
    // our save settles, retaining edits typed while that request was in flight.
    if (savingProfileRef.current || reconciledBotRef.current === bot) return;
    const incoming = normalizeBotSettingsPayload(
      {
        ...bot,
        identitySource: bot.identitySource ?? '',
        userContextSource: bot.userContextSource ?? '',
      },
      bot.name,
    );
    const next =
      botIdentityRef.current === bot.id
        ? reconcileBotSettingsDraft(
            savedSettingsRef.current,
            {
              name,
              description,
              identitySource,
              userContextSource,
              avatar,
              avatarColor,
              capabilities,
              skills: selectedSkills,
            },
            incoming,
            autosave.hasPendingModelSelection(),
          )
        : incoming;
    botIdentityRef.current = bot.id;
    reconciledBotRef.current = bot;
    savedSettingsRef.current = incoming;
    setName(next.name);
    setDescription(next.description);
    setIdentitySource(next.identitySource);
    setUserContextSource(next.userContextSource);
    setAvatar(next.avatar);
    setAvatarColor(next.avatarColor);
    setSelectedSkills(next.skills);
    setCapabilities(next.capabilities);
  }, [bot, autosave.status]);

  const updateCapability = <K extends keyof BotCapabilities>(key: K, value: BotCapabilities[K]) => {
    setCapabilities((current) => ({
      ...current,
      [key]: value,
      ...(key === 'fastMode' && current.modelOverride
        ? { modelOverride: { ...current.modelOverride, fastMode: value === 'ultrafast' ? 'ultrafast' : value === true } }
        : {}),
    }));
    autosave.onEdit('instant');
  };
  const handleBack = () => {
    void canLeave().then((allowed) => {
      if (allowed) onBack();
    });
  };
  // A cleared name is never saved (the previous one stays), so show that one
  // everywhere and restore it to the field once editing ends.
  const displayName = name.trim() || savedSettingsRef.current.name;
  const handleNameBlur = () => {
    if (name !== displayName) setName(displayName);
    void autosave.flush();
  };
  const handleDescriptionBlur = () => {
    const trimmed = description.trim();
    if (trimmed !== description) setDescription(trimmed);
    void autosave.flush();
  };

  if (bot.status === 'archived') {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-8">
        <div className="mx-auto flex max-w-xl flex-col gap-5">
          <header className="flex items-center gap-3">
            <BotAvatar bot={bot} size="lg" />
            <div>
              <p className="text-12 font-medium uppercase tracking-[0.16em] text-[var(--text-tertiary)]">
                {t('bots.lifecycle.stoppedTitle')}
              </p>
              <h1 className="mt-1 text-24 font-medium text-[var(--text-primary)]">{bot.name}</h1>
              {bot.description ? (
                <p className="mt-1 text-12 text-[var(--text-secondary)]">{bot.description}</p>
              ) : null}
            </div>
          </header>
          <BotLifecycleSettings bot={bot} onOpenSession={onOpenSession} />
        </div>
      </div>
    );
  }

  const handleChooseAvatar = async (portrait: string) => {
    if (avatarInFlight.current) return;
    avatarInFlight.current = true;
    setAvatarBusy(true);
    setAvatarError(false);
    try {
      await autosave.flush();
      if (autosave.isDirty()) return;
      // The picker chooses and crops on this computer; the teammate's own computer saves the image.
      const next = await target.profile.chooseAvatar(bot.id, portrait.split(',')[1]);
      if (!next) return;
      setAvatar(next.avatar);
      setAvatarColor(next.avatarColor);
    } catch {
      setAvatarError(true);
    } finally {
      avatarInFlight.current = false;
      setAvatarBusy(false);
    }
  };

  const avatarPicker = (
    <BotPortraitPicker
      disabled={avatarBusy}
      onChange={portrait => void handleChooseAvatar(portrait)}
      trigger={
        <button
          type="button"
          disabled={avatarBusy}
          aria-label={t('bots.profile.changeAvatar')}
          className="relative rounded-full outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:opacity-50"
        >
          <BotAvatar bot={{ name: displayName, avatar, avatarColor, deviceId: target.deviceId }} size="xl" />
          <span className="absolute bottom-0 right-0 flex h-6 w-6 items-center justify-center rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)]">
            <Camera size={12} aria-hidden="true" />
          </span>
        </button>
      }
    />
  );

  const invitationPending = bot.invitation && bot.invitation.stage !== 'ready'
    && !(bot.invitation.stage === 'avatar' && bot.canonicalSessionId);

  const settingsRows = ([
    ['profile', botSettingsIcons.profile, t('bots.profile.title')],
    ['personality', botSettingsIcons.personality, t('bots.profile.personality')],
    ['wallpaper', botSettingsIcons.wallpaper, t('bots.wallpaper.title')],
    ['memory', botSettingsIcons.memory, t('bots.memory.title')],
    ['projects', botSettingsIcons.projects, t('bots.projects.title')],
    // A V2 teammate's automations are its project's own (2026-11-10).
    ['automations', botSettingsIcons.routines, t('bots.automations.title')],
    ['model', botSettingsIcons.model, t('bots.settingsTabs.model')],
    ['voice', botSettingsIcons.voice, t('bots.voiceMode.settingsTitle')],
    ['capabilities', botSettingsIcons.capabilities, t('bots.capabilities.title')],
    ['channels', botSettingsIcons.channels, t('bots.channels.title')],
    ['history', botSettingsIcons.history, t('bots.historySearch.title')],
    // The Home folder is a path on the teammate's own computer.
    ['advanced', botSettingsIcons.advanced, t('bots.homeFolder.title')],
  ] as const).filter(
    ([id]) =>
      (id === 'wallpaper' ? wallpaperKey !== null : target.pages.has(id)) &&
      (id !== 'automations' || capabilities.projectMode === true),
  );
  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-8">
      <div className="mx-auto w-full max-w-xl">
        {invitationPending && (page === 'home' || page === 'model') ? (
          <BotInvitationWelcome bot={bot}
            onConfigureModel={page === 'model' ? undefined : () => go('model')}
            onRetry={async () => {
              // A retry must use the confirmed selection, never race an autosave.
              if (!await canLeave()) throw new Error('Bot settings have not been saved');
              await target.profile.retryInvitation(bot.id);
            }} />
        ) : null}
        <div className="flex min-h-12 flex-wrap items-center justify-between gap-3">
          {page !== 'home' ? (
            <div className="flex min-w-0 items-center gap-2">
              <button
                ref={pageBackButtonRef}
                type="button"
                onClick={() =>
                  void (async () => {
                    if (page === 'memory' && (await memoryBackRef.current?.())) return;
                    if (page === 'capabilities' && (await capabilityBackRef.current?.())) return;
                    go('home');
                  })()
                }
                aria-label={t('bots.settingsBack')}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] outline-none hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                <ArrowLeft size={18} />
              </button>
              <h2 className="text-14 font-medium text-[var(--text-primary)]">{pageTitle}</h2>
            </div>
          ) : (
            <span />
          )}
          {nameTaken ? (
            // The host rejects the rename; say why instead of a generic save failure and a futile retry.
            <p className="text-11 text-[var(--text-danger)]" role="alert">
              {t('bots.guided.duplicateName')}
            </p>
          ) : <BotSettingsSaveStatus autosave={autosave} modelPage={page === 'model'} sourceTooLong={sourceTooLong} />}
        </div>
        {page === 'home' ? (
          <>
            {!invitationPending ? (
              <div className="flex flex-col items-center pb-6 pt-2 text-center">
                {avatarPicker}
                <h1 className="mt-2 max-w-full break-words text-18 font-medium text-[var(--text-primary)]">
                  {displayName}
                </h1>
                {avatarError ? (
                  <p className="mt-2 text-12 text-[var(--text-danger)]" role="alert">
                    {t('bots.profile.avatarFailed')}
                  </p>
                ) : null}
              </div>
            ) : null}
            <div className="overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]">
              {settingsRows.map(([next, Icon, title]) => (
                <button
                  key={next}
                  ref={(node) => {
                    if (node) settingsRowRefs.current.set(next, node);
                    else settingsRowRefs.current.delete(next);
                  }}
                  type="button"
                  onMouseEnter={() => preloadBotSettingsSubpage(next)}
                  onFocus={() => preloadBotSettingsSubpage(next)}
                  onClick={() => void go(next)}
                  className="flex min-h-12 w-full items-center gap-3 border-b border-[var(--border-default)] px-4 py-3 text-left text-14 text-[var(--text-primary)] outline-none last:border-b-0 hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
                >
                  <Icon size={18} className="shrink-0 text-[var(--text-secondary)]" />
                  <span className="min-w-0 flex-1">{title}</span>
                  {next === 'wallpaper' && wallpaperSummary.customized && wallpaperSummary.wallpaperId ? (
                    <span className="max-w-[45%] shrink-0 truncate text-12 text-[var(--text-tertiary)]">
                      {t(`settings.appearance.wallpaper.options.${wallpaperSummary.wallpaperId}`)}
                    </span>
                  ) : null}
                  <ChevronRight size={14} className="shrink-0 text-[var(--text-tertiary)]" />
                </button>
              ))}
            </div>
            {!isRemote ? (
              <>
                <BotHomeComputerSetting bot={bot} />
                <CindyMergeSetting bot={bot} />
              </>
            ) : cloudCompanionAt(cloud, target.deviceId!, bot.id) ? (
              // The main computer can be changed from any computer (it is asked to hand the companion over).
              <>
                <BotHomeComputerSetting bot={{ id: bot.id, name: bot.name }} />
                <CindyMergeSetting bot={{ id: bot.id, name: bot.name }} />
              </>
            ) : (
              <p className="mt-4 truncate text-12 text-[var(--text-tertiary)]">{target.deviceName}</p>
            )}
            <div className="mt-6">
              <BotLifecycleSettings
                bot={bot}
                onOpenSession={onOpenSession}
                mode="actions"
                beforeAction={canLeave}
                onDeleted={() => navigate('/bots', { replace: true })}
              />
            </div>
          </>
        ) : null}
        <div hidden={page !== 'profile'} className="pt-3">
          <BotBasicProfileFields
            centeredAvatar
            readOnly={!!invitationPending}
            value={{ name, description, avatar, avatarColor }}
            avatarControl={avatarPicker}
            composition={autosave.composition}
            onNameBlur={handleNameBlur}
            onDescriptionBlur={handleDescriptionBlur}
            onChange={(next, kind) => {
              setName(next.name);
              setDescription(next.description);
              setAvatar(next.avatar);
              setAvatarColor(next.avatarColor);
              autosave.onEdit(kind);
            }}
          />
          {bot.invitation?.avatarSkipped ? (
            <p className="text-12 text-[var(--text-tertiary)]">
              {t('bots.invitation.avatarSkipped')}
              <button
                type="button"
                onClick={() => {
                  setPortraitRetryFailed(false);
                  void target.profile.retryInvitation(bot.id).catch(() => setPortraitRetryFailed(true));
                }}
                disabled={bot.invitation.stage === 'avatar'}
                className="ml-2 text-[var(--text-primary)] underline underline-offset-2 disabled:opacity-50"
              >
                {t('commonUi.retry')}
              </button>
              {portraitRetryFailed ? (
                <span role="alert">{t('bots.invitation.retryFailed')}</span>
              ) : null}
            </p>
          ) : null}
          {avatarError ? (
            <p className="text-center text-11 text-[var(--text-danger)]" role="alert">
              {t('bots.profile.avatarFailed')}
            </p>
          ) : null}
        </div>
        <div hidden={page !== 'personality'} className="pt-3">
          <BotProfileSourceField
            label={t('bots.profile.personality')}
            aria-label={t('bots.profile.personality')}
            readOnly={!!invitationPending}
            value={identitySource}
            onChange={(next) => {
              setIdentitySource(next);
              autosave.onEdit('text');
            }}
            onBlur={() => void autosave.flush()}
            {...autosave.composition}
            rows={6}
            className="min-h-40 max-h-96 resize-none overflow-y-auto p-3 leading-6 [field-sizing:content]"
          />
        </div>
        <section
          hidden={page !== 'model'}
          className="pt-3"
          aria-label={t('bots.settingsTabs.model')}
        >
          {/* 伙伴的模型统一在「模型供应商 → 智能路由」里设置(2026-11-26 用户裁决)：这里只说现状并给入口，不再有第二个编辑器。 */}
          <div data-testid="bot-model-controls" className="flex min-w-0 flex-col gap-3">
            <div data-testid="bot-primary-model-controls" className="flex min-w-0 flex-col gap-1.5">
              <span className="text-12 leading-[1.5] text-[var(--text-tertiary)]">
                {t('bots.model.primary')}
                <span aria-hidden="true"> · </span>
                <span>{followsDefaultModel(capabilities) ? t('bots.model.followsDefault') : t('bots.model.ownModel')}</span>
              </span>
              <BotModelChainEditor
                hiddenVendors={hiddenVendors}
                deviceId={target.deviceId}
                value={shownModelChain}
                disabled
                onChange={() => undefined}
              />
            </div>
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2">
              <span className="min-w-0 flex-1 text-13 leading-[1.5] text-[var(--text-secondary)]">{t('bots.model.managedInSettings')}</span>
              <Button variant="secondary" size="md" compact type="button" className="shrink-0"
                onClick={() => navigate('/settings?tab=model-groups&section=buddies')}>
                {t('bots.model.openSettings')}
              </Button>
            </div>
          </div>
        </section>
        {page === 'wallpaper' && wallpaperKey ? (
          <Suspense fallback={<BotSettingsSubpageFallback />}>
            <LazyBotWallpaperSettings companionKey={wallpaperKey} />
          </Suspense>
        ) : null}
        {page === 'projects' && (
          <Suspense fallback={<BotSettingsSubpageFallback />}>
            <LazyBotProjectsSettings key={bot.id} botId={bot.id} />
          </Suspense>
        )}
        {page === 'automations' && (
          <Suspense fallback={<BotSettingsSubpageFallback />}>
            <LazyBotAutomationsSettings key={bot.id} bot={bot} beforeLeave={canLeave} />
          </Suspense>
        )}
        {page === 'capabilities' && (
          <div>
            <BotCapabilitySettings
              // These open the settings of the computer this window runs on, not the teammate's.
              onConfigure={isRemote ? undefined : (kind, id) => {
                void canLeave().then(ok => {
                  if (!ok) return;
                  const toolSettings: Record<string, string> = {
                    browser: 'computer-use', computer: 'computer-use', android: 'computer-use',
                    ssh: 'remote-control&section=remoteControl.ssh',
                    slack: 'im-bot&section=imBot.cindy.slack', feishu_bot: 'im-bot', wechat: 'im-bot',
                  };
                  navigate(kind === 'skill' ? '/skillhub/local' : `/settings?tab=${toolSettings[id ?? ''] ?? 'builtin-tools'}`);
                });
              }}
              expanded={page === 'capabilities'}
              showCompanionPayloadPlugins={!isRemote}
              backRef={capabilityBackRef}
              leaveRef={capabilityLeaveRef}
              onInputHandoffChange={(allowed) => updateCapability('inputHandoff', allowed)}
              bot={bot}
              capabilities={capabilities}
              skills={selectedSkills}
              onChange={(kind, values) => {
                if (kind === 'skill') setSelectedSkills(values);
                setCapabilities((current) => ({
                  ...current,
                  ...(kind === 'skill'
                    ? { skillMode: 'allowlist' as const }
                    : kind === 'mcp'
                      ? { mcpMode: 'allowlist' as const, mcpServers: values }
                      : { toolsetMode: 'allowlist' as const, toolsets: values }),
                }));
                autosave.onEdit('instant');
              }}
            />
          </div>
        )}
        {page === 'channels' ? (
          <Suspense fallback={<BotSettingsSubpageFallback />}>
            <LazyBotChannelsPage bot={bot} />
          </Suspense>
        ) : null}
        {page === 'history' ? (
          <BotLifecycleSettings
            bot={bot}
            mode="history"
            onOpenSession={(...args) => {
              void canLeave().then((ok) => {
                if (ok) onOpenSession(...args);
              });
            }}
          />
        ) : null}
        {page === 'advanced' ? (
          <div className="mt-4 flex flex-col gap-5 px-4 pb-6">
            {!isRemote ? <BotWorkspaceLocationSettings key={bot.id} botId={bot.id} /> : null}
            <SettingsCard>
              <SettingsBlock className="px-5 py-4">
                <BotProjectRepositorySettings key={bot.id} botId={bot.id} />
              </SettingsBlock>
              {!isRemote ? (
                <SettingsBlock className="flex items-center justify-between gap-3 px-5 py-3.5">
                  <span
                    className="min-w-0 flex-1 truncate font-mono text-12 text-[var(--text-secondary)]"
                    title={bot.homeDir ?? undefined}
                  >
                    {bot.homeDir ?? ''}
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    compact
                    type="button"
                    className="shrink-0 gap-1.5"
                    disabled={!bot.homeDir}
                    onClick={() => {
                      if (!bot.homeDir) return;
                      setFolderError(null);
                      void window.electronAPI.openPath(bot.homeDir).then((result) => {
                        if (shouldShowOpenPathError(result))
                          setFolderError(result.error ?? t('bots.homeFolder.openFailed'));
                      });
                    }}
                  >
                    <FolderOpen size={13} aria-hidden />
                    {t('bots.homeFolder.open')}
                  </Button>
                </SettingsBlock>
              ) : null}
              {!isRemote && folderError ? (
                <SettingsBlock className="px-5 py-3">
                  <p className="text-12 text-[var(--text-danger)]" role="alert">
                    {folderError}
                  </p>
                </SettingsBlock>
              ) : null}
            </SettingsCard>
          </div>
        ) : null}
        {page === 'voice' ? (
          <Suspense fallback={<BotSettingsSubpageFallback />}>
            <LazyCompanionVoiceSettings botId={bot.id} sessionId={canonicalBotSessionId(bot) ?? undefined}
              beforeLeaveRef={voiceLeaveRef}
              onOpenGlobalVoiceSettings={isRemote ? undefined : () => {
                void canLeave().then((allowed) => {
                  if (allowed) navigate('/settings?tab=voice-input');
                });
              }}
              // Providers are connected in the settings of the computer the teammate runs on.
              onOpenProviders={isRemote ? undefined : () => {
                void canLeave().then((allowed) => {
                  if (allowed) navigate('/settings?tab=providers');
                });
              }} />
          </Suspense>
        ) : null}
        {page === 'memory' ? (
          <BotMemorySettings
            botId={bot.id}
            botName={name}
            memoryEnabled={capabilities.memory}
            onMemoryEnabledChange={(enabled) => updateCapability('memory', enabled)}
            aboutMe={{
              value: userContextSource,
              readOnly: !!invitationPending,
              onChange: (next) => {
                setUserContextSource(next);
                autosave.onEdit('text');
              },
              onBlur: () => void autosave.flush(),
              composition: autosave.composition,
            }}
            backRef={memoryBackRef}
            leaveRef={memoryLeaveRef}
          />
        ) : null}
      </div>
      <button type="button" onClick={handleBack} className="sr-only">
        {t('bots.backToChat')}
      </button>
    </div>
  );
}

export function BotsHomeView() {
  const { t } = useBotTranslation();
  const location = useLocation();
  const locationStateRef = useRef(location.state);
  locationStateRef.current = location.state;
  const navigate = useNavigate();
  const { botId, sessionId } = useParams();
  const [searchParams] = useSearchParams();
  const bots = useBotProfiles();
  const profileLoadState = useBotProfilesLoadState();
  const providerOnboarding = useProviderOnboarding({ dismissible: false });
  useProviders();
  const localPluginEngines = usePluginEngines(true);
  const { pluginEngineDevices: sharedPluginEngineDevices = [] } = useProviderShareAgentDevices();
  const { devices: selectableDevices } = useSelectableDevices();
  const canChoosePluginEngine = localPluginEngines.some(isPluginEngineSelectable)
    || sharedPluginEngineDevices.length > 0
    || selectableDevices.some((device) => device.online);
  const { availableVendors, loaded: availableAgentsLoaded } = useAvailableAgents();
  const hiddenVendors = useMemo<MakerVendor[]>(() => {
    if (!availableAgentsLoaded) return [];
    return (['cc', 'codex', 'pi'] as const).filter((item) => !availableVendors.has(item));
  }, [availableAgentsLoaded, availableVendors]);
  const hasDefaultModel = useSyncExternalStore(
    subscribeBotGlobalModel,
    () => getEffectiveBotModelChain().length > 0,
  );
  const creatingBotRef = useRef<{ botId: string; token: symbol } | null>(null);
  const [unavailableCanonicalId, setUnavailableCanonicalId] = useState<string | null>(null);
  const [isCreatingSession, setIsCreatingSession] = useState(false);
  const [createSessionError, setCreateSessionError] = useState<unknown>(null);
  const history = useContext(MainViewHistoryContext);
  const selectedBot = useMemo(() => bots.find((bot) => bot.id === botId && bot.status !== 'deleting') ?? null, [botId, bots]);
  const profilesLoaded = hasLoadedBotProfiles();
  const cloud = useCompanionCloud();
  // Demoted copies (home moved to another computer) are never the entry choice.
  const entryTarget = botEntryTarget(withoutShadowedBots(bots, cloud), history?.current.lastBotId);
  // An empty profile projection can predate the newly connected source/runtime.
  // Only followers may resume from live defaults; Main resolves the actual route
  // when opening the canonical task without writing a per-Bot override.
  const modelUnavailable =
    selectedBot?.capabilities.modelChain.length === 0 &&
    !(selectedBot.capabilities.modelChainOverride === null && hasDefaultModel);
  const currentCanonicalId = selectedBot ? canonicalBotSessionId(selectedBot) : undefined;
  const needsCanonicalCreation =
    !currentCanonicalId || unavailableCanonicalId === currentCanonicalId;
  const needsModelSelection = needsCanonicalCreation && modelUnavailable;
  const requiresProvider = providerOnboarding.visible && !canChoosePluginEngine
    && selectedBot?.capabilities.modelChain[0]?.harness !== 'acp';
  const needsProviderConnection = needsCanonicalCreation && requiresProvider;
  // `?add=1` 是阵容还在弹模态那阵子的入口。阵容页面化之后它只剩兼容职责:
  // 老书签、老深链通过 /bots/roster 复用同一个创建弹窗。
  const addRequested = searchParams.get('add') === '1';
  const settingsOpen = searchParams.get('settings') === '1';

  const createCanonicalSession = useCallback(
    async (
      bot: BotProfile,
      expectedCanonicalSessionId: string | null = canonicalBotSessionId(bot) ?? null,
      recoverMissingOnly = false,
    ): Promise<import('@/lib/ccAgent.types').Session> => {
      try {
        setCreateSessionError(null);
        const result = await createBotCanonicalSessionWithRetry(() =>
          window.electronAPI.localDb.bots.createCanonicalSession({
            botId: bot.id,
            expectedCanonicalSessionId,
            expectedProfileVersion: bot.currentVersion ?? 1,
            recoverMissingOnly,
          }),
        );
        const updated = result.session;
        setCanonicalBotSession(bot.id, {
          id: updated.id,
          title: updated.title,
          updatedAt: Date.now(),
        });
        return updated;
      } catch (error) {
        setCreateSessionError(error);
        throw error;
      }
    },
    [],
  );

  const retryCanonicalSessionCreation = useCallback(
    async (bot: BotProfile): Promise<void> => {
      creatingBotRef.current = null;
      setCreateSessionError(null);
      setIsCreatingSession(true);
      try {
        const session = await createCanonicalSession(bot);
        navigate(`/bots/${bot.id}/session/${session.id}`, { replace: true });
      } catch {
        // createCanonicalSession stores the actual IPC error for the error state.
      } finally {
        creatingBotRef.current = null;
        setIsCreatingSession(false);
      }
    },
    [createCanonicalSession, navigate],
  );

  useEffect(() => {
    if (!addRequested) return;
    navigate('/bots/roster', { replace: true });
  }, [addRequested, navigate]);

  useEffect(() => {
    if (addRequested || !profilesLoaded || selectedBot) return;
    // Wait for the authoritative roster before deciding a remembered/deep-linked
    // profile is gone. Missing Cindy is not an empty roster.
    const target = entryTarget;
    if (target) {
      const query = searchParams.toString();
      const nextQuery =
        target.status !== 'active'
          ? new URLSearchParams({ ...Object.fromEntries(searchParams), settings: '1' }).toString()
          : query;
      if (!nextQuery && target.status === 'active') {
        const direct = botOpenRoute(target);
        navigate(direct.to, direct.state ? { replace: true, state: direct.state } : { replace: true });
      } else {
        navigate(`/bots/${target.id}${nextQuery ? `?${nextQuery}` : ''}`, { replace: true });
      }
    } else if (botId) {
      navigate('/bots', { replace: true });
    }
  }, [addRequested, botId, entryTarget, profilesLoaded, navigate, searchParams, selectedBot]);

  // 顶栏注入区:伙伴页保留「头像 + 名字」入口;设置页升级成
  // 「头像 + 名字 > 设置」面包屑,让当前页归属一眼可见。
  const headerContent = useMemo(
    () =>
      selectedBot ? (
        <button
          type="button"
          onClick={() => navigate(`/bots/${selectedBot.id}?settings=1`)}
          title={t('bots.settings')}
          className="flex min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-13 font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          <BotAvatar bot={selectedBot} size="xs" />
          <span className="min-w-0 truncate">{selectedBot.name}</span>
        </button>
      ) : (
        <div className="flex items-center gap-2 text-13 font-medium text-[var(--text-primary)]">
          <Bot size={15} />
          {t('bots.title')}
        </div>
      ),
    [navigate, selectedBot, t],
  );
  useRegisterContentHeader(headerContent);

  // The hand-off below keys on the fields that decide it, not on the row's
  // identity: a roster refresh that only moves previews or unread counts must
  // not restart the main-chat validation. It reads the latest row via this ref,
  // synced by the effect declared just before it.
  const selectedBotRef = useRef(selectedBot);
  useEffect(() => {
    selectedBotRef.current = selectedBot;
  });
  const selectedBotId = selectedBot?.id;
  const recoveryModelSaves = useRef<ReturnType<typeof createBuddyModelSaveQueue> | null>(null);
  useEffect(() => {
    if (!selectedBotId) return;
    // A merged picker choice emits the concrete model and route in one click.
    // Save the combined choice before an optimistic profile update leaves recovery.
    const queue = createBuddyModelSaveQueue({
      async save(id, chain) {
        const bot = selectedBotRef.current;
        if (bot?.id !== id || !chain) return;
        const capabilities = capabilitiesWithModelChain(bot.capabilities, chain);
        if (capabilities) await updateBotProfile(id, { capabilities });
      },
      onError: () => setCreateSessionError(true),
    });
    recoveryModelSaves.current = queue;
    return () => {
      queue.dispose();
      recoveryModelSaves.current = null;
    };
  }, [selectedBotId]);
  const selectedBotStatus = selectedBot?.status;
  // A profile save (version bump) still re-runs it, so creation that lost its
  // version check to a concurrent save retries with the new version.
  const selectedBotVersion = selectedBot?.currentVersion;
  const selectedInvitationPending =
    !!selectedBot?.invitation && selectedBot.invitation.stage !== 'ready' && !selectedBot.canonicalSessionId;

  useEffect(() => {
    const selectedBot = selectedBotRef.current;
    if (needsProviderConnection || needsModelSelection) return;
    if (selectedInvitationPending) return;
    if (!selectedBot || shouldDeferCanonicalBotSessionNavigation({ settingsOpen, addRequested }))
      return;
    if (selectedBot.status !== 'active') {
      navigate(`/bots/${selectedBot.id}?settings=1`, { replace: true });
      return;
    }

    const canonicalSessionId = canonicalBotSessionId(selectedBot);
    // Creation's CAS needs the current profile version, which a later refresh may have advanced.
    const latestBot = () => (selectedBotRef.current?.id === selectedBot.id ? selectedBotRef.current : selectedBot);
    let cancelled = false;
    // Read existing history even without a route; only reconstruction needs one.
    const deferReconstruction = () => {
      if (!requiresProvider && !modelUnavailable) return false;
      setUnavailableCanonicalId(canonicalSessionId ?? null);
      return true;
    };
    if (canonicalSessionId) {
      setIsCreatingSession(false);
      void withBotCanonicalSessionReadTimeout(() => sessionService.get(canonicalSessionId))
        .then(async (session) => {
          if (cancelled) return;
          if (session.status !== 'active') {
            if (deferReconstruction()) return;
            setIsCreatingSession(true);
            const next = await createCanonicalSession(latestBot());
            if (!cancelled) {
              setIsCreatingSession(false);
              if (next) navigate(`/bots/${selectedBot.id}/session/${next.id}`, { replace: true });
            }
            return;
          }
          if (session.source !== 'bot') {
            if (deferReconstruction()) return;
            // A renderer-held canonicalSessionId is not authority to reclassify an
            // arbitrary existing Session. Preserve the existing task and create a
            // fresh Bot-owned Session instead.
            setIsCreatingSession(true);
            const next = await createCanonicalSession(latestBot());
            if (!cancelled) {
              setIsCreatingSession(false);
              if (next) navigate(`/bots/${selectedBot.id}/session/${next.id}`, { replace: true });
            }
            return;
          }
          setCanonicalBotSession(selectedBot.id, {
            id: session.id,
            title: session.title || selectedBot.name,
            updatedAt: Date.parse(session.updatedAt) || Date.now(),
          });
          if (!cancelled && sessionId !== session.id) {
            navigate(`/bots/${selectedBot.id}/session/${session.id}`, {
              replace: true,
              ...(locationStateRef.current ? { state: locationStateRef.current } : {}),
            });
          }
        })
        .catch(async () => {
          if (cancelled || deferReconstruction()) return;
          setIsCreatingSession(true);
          // The profile pointer is still the CAS authority even when its Session
          // row disappeared. Passing null can never repair that state because
          // main correctly sees a non-null canonical pointer. Preserve the
          // observed id so a concurrent recovery still loses the CAS safely.
          const next = await createCanonicalSession(latestBot(), canonicalSessionId, true).catch(
            () => null,
          );
          if (!cancelled) {
            setIsCreatingSession(false);
            if (next) navigate(`/bots/${selectedBot.id}/session/${next.id}`, { replace: true });
          }
        });
      return () => {
        cancelled = true;
      };
    }

    if (sessionId || creatingBotRef.current?.botId === selectedBot.id) return;

    const attemptToken = Symbol('bot-canonical-create');
    creatingBotRef.current = { botId: selectedBot.id, token: attemptToken };
    setIsCreatingSession(true);
    void createCanonicalSession(latestBot())
      .then((session) => {
        if (cancelled) return;
        navigate(`/bots/${selectedBot.id}/session/${session.id}`, { replace: true });
      })
      .catch(() => {
        if (cancelled) return;
      })
      .finally(() => {
        if (creatingBotRef.current?.token === attemptToken) {
          creatingBotRef.current = null;
        }
        if (!cancelled) setIsCreatingSession(false);
      });

    return () => {
      cancelled = true;
      if (creatingBotRef.current?.token === attemptToken) {
        creatingBotRef.current = null;
      }
    };
  }, [
    addRequested,
    createCanonicalSession,
    selectedBotId,
    selectedBotStatus,
    selectedBotVersion,
    currentCanonicalId,
    selectedInvitationPending,
    sessionId,
    settingsOpen,
    navigate,
    requiresProvider,
    needsModelSelection,
    needsProviderConnection,
    modelUnavailable,
  ]);

  // Only an unknown roster needs full-page recovery; a refresh must not discard
  // an already-open creation draft. Reading the roster also precedes onboarding.
  if (!profilesLoaded && !selectedBot && !entryTarget && profileLoadState === 'error') {
    return <main className="flex h-full items-center justify-center px-6" role="main"><BotRosterLoadError /></main>;
  }

  if (needsProviderConnection && !settingsOpen) {
    return (
      <main className="flex h-full items-center justify-center px-6" role="main">
        <ConnectProviderCard dismissible={false} />
      </main>
    );
  }

  if (!selectedBot && (!profilesLoaded || entryTarget)) return <main className="flex h-full items-center justify-center"><Spinner size={20} /></main>;
  if (!selectedBot) return <BotRosterView inline />;

  if (needsModelSelection) {
    return (
      <main className="flex h-full flex-col items-center justify-center gap-3 px-6" role="main">
        <BotModelChainEditor
          label={t('bots.settingsTabs.model')}
          hiddenVendors={hiddenVendors}
          value={[]}
          onNavigateToProviders={() => navigate('/settings?tab=providers')}
          onChange={(modelChain) => {
            if (!modelChain[0]?.model) return;
            setCreateSessionError(null);
            recoveryModelSaves.current?.enqueue(selectedBot.id, modelChain);
          }}
        />
        {createSessionError ? (
          <p role="alert" className="text-12 text-[var(--text-danger)]">
            {t('bots.createWizard.createFailed')}
          </p>
        ) : null}
      </main>
    );
  }

  if (
    selectedBot.invitation && selectedBot.invitation.stage !== 'ready' && !selectedBot.canonicalSessionId
  )
    return (
      <main className="flex h-full items-center justify-center px-6" role="main">
        <BotInvitationWelcome bot={selectedBot}
          onConfigureModel={() => navigate('/settings?tab=model-groups&section=buddies')} />
      </main>
    );

  return (
    <main className="flex h-full items-center justify-center bg-[var(--surface)]" role="main">
      {createSessionError && !isCreatingSession ? (
        <div className="flex max-w-lg flex-col items-center gap-3 px-6 text-center">
          <p className="text-13 text-[var(--text-secondary)]">
            {t('ccAgent.draft.createSessionFailed')}
          </p>
          {/* 文案写着「请重试」,却没有任何能按的东西 —— 只能切走再切回来才会重建
              (2026-08-21 实测撞上一次瞬时失败)。这里补上真正的重试入口。 */}
          {selectedBot ? (
            <Button
              variant="secondary"
              size="md"
              compact
              type="button"
              onClick={() => void retryCanonicalSessionCreation(selectedBot)}
            >
              {t('commonUi.retry')}
            </Button>
          ) : null}
        </div>
      ) : (
        // Opening a Bot is a hand-off to its canonical chat, not a page of its
        // own: show a quiet spinner instead of full-screen "loading" text.
        <Spinner
          size={20}
          className="text-[var(--text-tertiary)]"
          role="status"
          aria-label={t('ccAgent.common.loading')}
        />
      )}
    </main>
  );
}
