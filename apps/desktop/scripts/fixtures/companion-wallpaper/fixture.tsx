import { useEffect, useMemo } from 'react';
import { createMemoryRouter, RouterProvider, useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { MessageSquare, Sparkles, Paperclip, ArrowUp } from 'lucide-react';

import { AppFrame, mountPage, subscription, type UiPageContext } from '../../ui-page/harness';
import {
  DEFAULT_APPEARANCE_SETTINGS,
  type AppearanceSettings,
  type WallpaperId,
} from '../../../src/shared/appearanceSettings';
import {
  applyCompanionWallpaperPatch,
  type CompanionWallpaperMap,
  type CompanionWallpaperPatch,
} from '../../../src/shared/companionWallpapers';
import {
  WallpaperSettingsProvider,
  useSetRouteCompanionWallpaper,
} from '../../../src/renderer/hooks/useWallpaperSettings';
import { BotAvatar } from '../../../src/renderer/features/bots/BotAvatar';
import { BotSessionContentHeaderRegistration } from '../../../src/renderer/features/bots/BotSessionContentHeader';
import { BotSettingsDrawer } from '../../../src/renderer/features/bots/BotSettingsDrawer';
import { companionWallpaperKeyFromPathname } from '../../../src/renderer/features/bots/companionWallpaperKey';
import { refreshBotProfiles, type BotProfile } from '../../../src/renderer/features/bots/botStore';
import { useRegisterContentHeader } from '../../../src/renderer/features/feature-context';
import { cn } from '../../../src/renderer/lib/utils';

// Full-resolution official wallpapers so screenshots render crisp originals, not low-res thumbnails.
import cindyNeonFull from '../../../src/renderer/assets/wallpapers/cindy-neon.webp';
import cindyWhisperFull from '../../../src/renderer/assets/wallpapers/cindy-whisper.webp';
import cindyNightGlanceFull from '../../../src/renderer/assets/wallpapers/cindy-night-glance.webp';
import cindyScarletStrollFull from '../../../src/renderer/assets/wallpapers/cindy-scarlet-stroll.webp';
import cindyPrismFull from '../../../src/renderer/assets/wallpapers/cindy-prism.webp';
import oceanCloudsFull from '../../../src/renderer/assets/wallpapers/ocean-clouds.webp';
import duneDawnFull from '../../../src/renderer/assets/wallpapers/dune-dawn.webp';
import nightLaunchFull from '../../../src/renderer/assets/wallpapers/night-launch.webp';
import silentOrbitsFull from '../../../src/renderer/assets/wallpapers/silent-orbits.webp';
import planetDawnFull from '../../../src/renderer/assets/wallpapers/planet-dawn.webp';
import indigoFoldsFull from '../../../src/renderer/assets/wallpapers/indigo-folds.webp';
import duneSphereFull from '../../../src/renderer/assets/wallpapers/dune-sphere.webp';
import roseQuartzFull from '../../../src/renderer/assets/wallpapers/rose-quartz.webp';

const FULL_RES_WALLPAPERS: Partial<Record<WallpaperId, string>> = {
  'cindy-neon': cindyNeonFull,
  'cindy-whisper': cindyWhisperFull,
  'cindy-night-glance': cindyNightGlanceFull,
  'cindy-scarlet-stroll': cindyScarletStrollFull,
  'cindy-prism': cindyPrismFull,
  'ocean-clouds': oceanCloudsFull,
  'dune-dawn': duneDawnFull,
  'night-launch': nightLaunchFull,
  'silent-orbits': silentOrbitsFull,
  'planet-dawn': planetDawnFull,
  'indigo-folds': indigoFoldsFull,
  'dune-sphere': duneSphereFull,
  'rose-quartz': roseQuartzFull,
};

interface FixtureBuddy {
  id: string;
  name: string;
  description: string;
  avatar: string;
  avatarColor: string;
  templateId?: string;
  greeting: string;
  userAsk: string;
  reply: string;
}

const BUDDIES: FixtureBuddy[] = [
  {
    id: 'bot-lin',
    name: '林雾',
    description: '界面设计与视觉走查伙伴',
    avatar: '🌿',
    avatarColor: 'emerald',
    greeting: '下午好！今天要一起打磨哪个页面的视觉细节？',
    userAsk: '帮我确认一下，进入不同伙伴时整个 App 的氛围和层次怎么区分更自然？',
    reply:
      '可以给每位伙伴单独配置一张专属壁纸。进入该伙伴时整个窗口平滑切换过去，离开回到普通任务或其他未设置的伙伴时再恢复成应用全局壁纸，既保留沉浸感又不打扰日常工作流。',
  },
  {
    id: 'bot-aria',
    name: '星野',
    description: '架构设计与技术调研伙伴',
    avatar: '🌊',
    avatarColor: 'indigo',
    greeting: '嗨，今天的研究笔记和方案对比都整理好了。',
    userAsk: '每个伙伴的独立壁纸怎么存，切电脑或删伙伴时会有残留吗？',
    reply:
      '独立壁纸和应用全局壁纸一样，保存在当前桌面端配置里；自定义图片和 MP4 复用 `client-wallpaper` 存储并统一引用计数，删除伙伴时会自动清理并回收未引用的媒体文件。',
  },
  {
    id: 'bot-cindy',
    name: 'Cindy',
    description: '你的日常全能伙伴',
    avatar: '✨',
    avatarColor: 'amber',
    templateId: 'cindy-default',
    greeting: '随时待命，有什么需要我先帮你处理？',
    userAsk: '我没给 Cindy 单独设壁纸，现在应该显示哪一张？',
    reply: '默认保持「跟随应用」，所以这里会自动沿用你在应用外观设置里选择的全局壁纸。',
  },
];

function makeBotProfile(buddy: FixtureBuddy): BotProfile {
  return {
    id: buddy.id,
    name: buddy.name,
    description: buddy.description,
    identitySource: buddy.description,
    userContextSource: '',
    templateId: buddy.templateId,
    avatar: buddy.avatar,
    avatarColor: buddy.avatarColor,
    enabled: true,
    status: 'active',
    skills: [],
    currentVersion: 1,
    createdAt: 1_730_000_000_000,
    canonicalSessionId: `session-${buddy.id}`,
    sessions: [],
    capabilities: {
      harness: 'pi',
      model: 'gpt-5',
      modelChain: [{ harness: 'pi', model: 'gpt-5', providerId: null, effort: '', fastMode: false }],
      memory: true,
      permissions: 'ask',
    },
  };
}

function FixtureSidebar() {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();

  return (
    <div className="relative flex h-full flex-col">
      <div className="sidebar-frost pointer-events-none absolute inset-0" />
      <div className="relative flex h-12 shrink-0 items-center gap-2 px-4 pt-1">
        <div className="flex h-6 w-6 items-center justify-center rounded-lg bg-[var(--surface-hover)] text-[var(--text-primary)]">
          <Sparkles size={13} />
        </div>
        <span className="text-14 font-semibold tracking-tight text-[var(--text-primary)]">Cindy</span>
      </div>

      <div className="relative flex-1 space-y-5 overflow-y-auto px-2.5 py-2">
        <section>
          <div className="px-2 pb-1.5 text-11 font-medium text-[var(--text-tertiary)]">
            {t('bots.title')}
          </div>
          <ul className="space-y-0.5">
            {BUDDIES.map((buddy) => {
              const active = location.pathname.startsWith(`/bots/${buddy.id}`);
              return (
                <li key={buddy.id}>
                  <button
                    type="button"
                    data-testid={`sidebar-buddy-${buddy.id}`}
                    onClick={() => navigate(`/bots/${buddy.id}`)}
                    className={cn(
                      'flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left text-13 transition-colors',
                      active
                        ? 'bg-[var(--surface-active)] font-medium text-[var(--text-primary)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    <BotAvatar bot={buddy} size="xs" />
                    <span className="min-w-0 flex-1 truncate">{buddy.name}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>

        <section>
          <div className="px-2 pb-1.5 text-11 font-medium text-[var(--text-tertiary)]">任务</div>
          <ul className="space-y-0.5">
            <li>
              <button
                type="button"
                data-testid="sidebar-task-ordinary"
                onClick={() => navigate('/cc-agent/task-release')}
                className={cn(
                  'flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left text-13 transition-colors',
                  location.pathname.startsWith('/cc-agent/')
                    ? 'bg-[var(--surface-active)] font-medium text-[var(--text-primary)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                )}
              >
                <MessageSquare size={14} className="shrink-0 text-[var(--text-tertiary)]" />
                <span className="min-w-0 flex-1 truncate">桌面端 2.4 发布清单</span>
              </button>
            </li>
          </ul>
        </section>
      </div>
    </div>
  );
}

function ChatSurface({
  title,
  greeting,
  userAsk,
  reply,
}: {
  title: string;
  greeting: string;
  userAsk: string;
  reply: string;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex-1 overflow-y-auto px-8 py-6">
        <div className="mx-auto max-w-2xl space-y-5">
          <div className="text-12 text-[var(--text-secondary)]">{title}</div>
          <p className="max-w-[88%] text-14 leading-7 text-[var(--text-primary)]">{greeting}</p>
          <div className="flex justify-end">
            <div className="max-w-[80%] rounded-2xl bg-[var(--msg-user-bg)] px-4 py-3 text-13 leading-6 text-[var(--text-primary)]">
              {userAsk}
            </div>
          </div>
          <p className="max-w-[88%] text-14 leading-7 text-[var(--text-primary)]">{reply}</p>
        </div>
      </div>

      <div className="wallpaper-composer-zone shrink-0 px-8 pb-5 pt-2">
        <div className="mx-auto flex max-w-2xl items-center gap-2 rounded-2xl border border-[var(--border-default)] bg-[var(--surface-elevated)]/90 px-3.5 py-2.5 shadow-sm backdrop-blur-md">
          <Paperclip size={15} className="shrink-0 text-[var(--text-tertiary)]" />
          <span className="flex-1 text-13 text-[var(--text-tertiary)]">
            输入消息，按 Enter 发送…
          </span>
          <span className="flex h-7 w-7 items-center justify-center rounded-full bg-[var(--text-primary)] text-[var(--surface)]">
            <ArrowUp size={14} />
          </span>
        </div>
      </div>
    </div>
  );
}

function OrdinaryTaskHeader() {
  useRegisterContentHeader(
    useMemo(
      () => (
        <div className="flex h-full items-center gap-2 px-1 text-13 font-medium text-[var(--text-primary)]">
          <MessageSquare size={14} className="text-[var(--text-tertiary)]" />
          <span className="truncate">桌面端 2.4 发布清单</span>
        </div>
      ),
      [],
    ),
  );
  return null;
}

function WorkspaceShell() {
  const location = useLocation();
  // Mirror MainLayout's route -> companion wallpaper binding verbatim.
  const companionKey = companionWallpaperKeyFromPathname(location.pathname, null);
  useSetRouteCompanionWallpaper(companionKey);

  useEffect(() => {
    void refreshBotProfiles();
  }, []);

  const activeBuddy = BUDDIES.find((item) => location.pathname.startsWith(`/bots/${item.id}`));

  return (
    <>
      <AppFrame sidebar={<FixtureSidebar />} header>
        {activeBuddy ? (
          <>
            <BotSessionContentHeaderRegistration
              bot={{
                id: activeBuddy.id,
                name: activeBuddy.name,
                avatar: activeBuddy.avatar,
                avatarColor: activeBuddy.avatarColor,
                templateId: activeBuddy.templateId,
                canonicalChat: true,
              }}
            />
            <ChatSurface
              title={`${activeBuddy.name} · ${activeBuddy.description}`}
              greeting={activeBuddy.greeting}
              userAsk={activeBuddy.userAsk}
              reply={activeBuddy.reply}
            />
          </>
        ) : (
          <>
            <OrdinaryTaskHeader />
            <ChatSurface
              title="普通任务 · 跟随应用全局壁纸"
              greeting="这是普通任务视图，不绑定任何伙伴的独立壁纸。"
              userAsk="从伙伴切回普通任务后，应用壁纸应该是什么？"
              reply="会自动恢复为你在「设置 → 外观 → 壁纸」中配置的应用全局壁纸。"
            />
          </>
        )}
      </AppFrame>
      <BotSettingsDrawer />
    </>
  );
}

function FixtureApp() {
  const router = useMemo(
    () =>
      createMemoryRouter([{ path: '*', element: <WorkspaceShell /> }], {
        initialEntries: ['/bots/bot-lin'],
      }),
    [],
  );
  return (
    <WallpaperSettingsProvider>
      <RouterProvider router={router} />
    </WallpaperSettingsProvider>
  );
}

function createWallpaperHost(ctx: UiPageContext) {
  const data = (ctx.data ?? {}) as {
    appWallpaperId?: WallpaperId;
    appWallpaperVisibility?: number;
    initialBuddyWallpapers?: CompanionWallpaperMap;
  };
  let appSettings: AppearanceSettings = {
    ...DEFAULT_APPEARANCE_SETTINGS,
    wallpaperId: data.appWallpaperId ?? 'none',
    wallpaperVisibility: data.appWallpaperVisibility ?? null,
  };
  let buddyMap: CompanionWallpaperMap = { ...(data.initialBuddyWallpapers ?? {}) };

  const appListeners = new Set<(next: AppearanceSettings) => void>();
  const buddyListeners = new Set<(next: CompanionWallpaperMap) => void>();

  const emitApp = () => {
    for (const fn of appListeners) fn(appSettings);
  };
  const emitBuddies = () => {
    for (const fn of buddyListeners) fn(buddyMap);
  };

  return {
    platform: 'darwin',
    appearanceSettings: {
      getSync: () => appSettings,
      get: async () => ({ value: appSettings, overrides: {} }),
      onChanged: (fn: (next: AppearanceSettings) => void) => {
        appListeners.add(fn);
        return () => appListeners.delete(fn);
      },
      setPatch: async (patch: Partial<AppearanceSettings>) => {
        appSettings = { ...appSettings, ...patch };
        emitApp();
        return appSettings;
      },
      reset: async () => {
        appSettings = { ...DEFAULT_APPEARANCE_SETTINGS };
        emitApp();
        return appSettings;
      },
      resetFields: async () => {
        appSettings = { ...DEFAULT_APPEARANCE_SETTINGS };
        emitApp();
        return appSettings;
      },
      ensureWallpaperImage: async (id: WallpaperId) => FULL_RES_WALLPAPERS[id] ?? null,
      ensureWallpaperVideo: async () => null,
      onWallpaperDownloadProgress: subscription('wallpaper-download-progress'),
      importWallpaper: async () => null,
      removeWallpaper: async () => appSettings,
    },
    companionWallpapers: {
      getSync: () => buddyMap,
      get: async () => buddyMap,
      onChanged: (fn: (next: CompanionWallpaperMap) => void) => {
        buddyListeners.add(fn);
        return () => buddyListeners.delete(fn);
      },
      setPatch: async (key: string, patch: CompanionWallpaperPatch) => {
        const updated = applyCompanionWallpaperPatch(buddyMap[key], patch);
        const next = { ...buddyMap };
        if (updated) next[key] = updated;
        else delete next[key];
        buddyMap = next;
        emitBuddies();
        return buddyMap;
      },
      reset: async (key: string) => {
        const next = { ...buddyMap };
        delete next[key];
        buddyMap = next;
        emitBuddies();
        return buddyMap;
      },
      importWallpaper: async () => null,
      removeWallpaper: async () => buddyMap,
    },
    localDb: {
      bots: {
        list: async () => BUDDIES.map(makeBotProfile),
        onChanged: subscription('bots-changed'),
      },
    },
    maker: {
      getCompanionCloudState: async () => ({
        enabled: false,
        selfDeviceId: 'fixture-mac',
        humanActorId: 'fixture-user',
        demotedBotIds: [],
        actors: [],
      }),
      onCompanionCloudStateChanged: subscription('cloud-state'),
      listAvailableAgents: async () => ['pi', 'codex', 'claude-code'],
      listPluginEngines: async () => [],
      onPluginEnginesChanged: subscription('plugin-engines'),
      onProvidersChanged: subscription('providers'),
      getCapabilities: async () => ({
        hasFastMode: false,
        availableModels: [{ id: 'gpt-5', displayName: 'GPT-5' }],
        effortLevels: [],
        permissionModes: [{ id: 'auto', displayName: 'Auto' }],
        turnPermissionPolicy: { supported: { supported: true }, unsupportedPermissionModes: [] },
      }),
      listBotGroups: async () => [],
      onBotGroupsChanged: subscription('bot-groups'),
      listBotMemory: async () => [],
      listBotSkills: async () => [],
    },
    deviceLink: {
      listDevices: async () => [],
      onDevicesChanged: subscription('devices-changed'),
      onRemotePush: subscription('remote-push'),
    },
    modelGroups: {
      get: async () => ({ groups: [], assignments: {} }),
      onChanged: subscription('model-groups-changed'),
    },
  };
}

void mountPage({
  host: createWallpaperHost,
  render: () => <FixtureApp />,
});
