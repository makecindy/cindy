import type { AppActionHandlers } from '../../shared/appActions/define';
import type { desktopActions } from '../../shared/appActions/desktop';
import type { AgentIslandSoundChoice, AgentIslandSoundId } from '../../shared/agentIsland';
import type { AppShortcutId } from '../../shared/appShortcuts';
import * as island from '@/hooks/useAgentIslandSettings';
import { chatLayoutPreference } from '@/hooks/useChatLayoutPreference';
import { runningIndicatorPreference } from '@/hooks/useRunningIndicatorPreference';
import { getMediaPreviewOpenPreference, setMediaPreviewOpenPreference } from '@/hooks/useMediaPreviewOpenPreference';
import { getTerminalPreferCtrlShortcuts, setTerminalPreferCtrlShortcuts } from '@/lib/terminalShortcutPriority';
import { getVimModeEnabled, setVimModeEnabled } from '@/lib/vimModePreference';
import { readDesktopUserBubblePreference, setDesktopUserBubblePreference } from '@/appearance/userBubblePreference';
import { getDefaultNewTaskWorkingDir, setDefaultNewTaskWorkingDir } from '@/state/defaultNewTaskWorkingDir';
import { getTaskEditor, setTaskEditor } from '@/state/taskEditor';
import { getNewChatDefaultPermissionMode, setNewChatDefaultPermissionMode } from '@/state/newMakerDraft';
import { getDataOwnerGeneration, isDataOwnerIdCurrent } from '@/contexts/dataOwnerGeneration';
import { resetMainLayout } from '@/layout/resetMainLayout';
import { parseUserBubblePreference } from '@cindy/maker-shared';
import { AppActionError, requireApplied, unavailable } from './error';

const api = () => window.electronAPI;

function owner(): string {
  return getDataOwnerGeneration().dataOwnerId ?? unavailable('请先登录 Cindy。');
}

async function readWindow() {
  const behavior = api().windowBehavior;
  const platform = api().platform;
  return {
    loginItem: await behavior.getLoginItem(),
    menuBar: await behavior.getMenubarState(),
    closeBehavior: platform === 'win32' ? await behavior.getWindowsCloseBehavior()
      : platform === 'linux' ? await behavior.getLinuxCloseBehavior() : 'not-applicable',
  };
}

async function readAway() {
  const [{ customImageDataUrl, ...lock }, power] = await Promise.all([
    api().windowBehavior.getAwayGuardState(), api().deviceLink.getState()]);
  return { privacyLock: { ...lock, hasCustomCover: Boolean(customImageDataUrl) },
    keepAwake: power.keepAwake, keepAwakeOnBattery: power.keepAwakeOnBattery, hasBattery: power.hasBattery };
}

async function readIsland() {
  return {
    supported: island.isAgentIslandSupported(), enabled: island.getAgentIslandEnabled(),
    subtleReminders: island.getAgentIslandSubtleReminders(), liveActivity: island.getAgentIslandLiveActivity(),
    mascotSkin: island.getAgentIslandMascotSkin(), sound: island.getAgentIslandSoundSettings(),
    display: island.getAgentIslandDisplayTarget(), displays: await island.loadAgentIslandDisplayOptions(),
  };
}

function readChatAppearance() {
  return { ...chatLayoutPreference.read(), userBubble: readDesktopUserBubblePreference(),
    runningIndicator: runningIndicatorPreference.read(), mediaPreview: getMediaPreviewOpenPreference(),
    terminalPrefersCtrlShortcuts: getTerminalPreferCtrlShortcuts(), vimMode: getVimModeEnabled() };
}

function readNewTask() {
  const id = owner();
  return { defaultDirectory: getDefaultNewTaskWorkingDir(id), editor: getTaskEditor(id),
    defaultPermission: getNewChatDefaultPermissionMode() };
}

export const desktopHandlers: AppActionHandlers<typeof desktopActions> = {
  'window.read': readWindow,
  'window.update': async ({ openAtLogin, menuBar, closeBehavior }) => {
    const behavior = api().windowBehavior;
    const platform = api().platform;
    if (closeBehavior !== undefined && (platform === 'darwin' || closeBehavior === (platform === 'win32' ? 'minimize' : 'tray')))
      unavailable('这个系统不支持这种关闭窗口行为。');
    if (openAtLogin !== undefined) await behavior.setLoginItem(openAtLogin);
    if (menuBar !== undefined) await behavior.setMenubarEnabled(menuBar);
    if (closeBehavior === 'minimize') await behavior.setLinuxCloseBehavior(closeBehavior);
    else if (closeBehavior === 'tray') await behavior.setWindowsCloseBehavior(closeBehavior);
    else if (closeBehavior) await (platform === 'win32' ? behavior.setWindowsCloseBehavior(closeBehavior) : behavior.setLinuxCloseBehavior(closeBehavior));
    return readWindow();
  },
  'away.read': readAway,
  'away.update': async ({ keepAwake, keepAwakeOnBattery, privacyLock, delaySeconds, cover }) => {
    const behavior = api().windowBehavior;
    if (privacyLock !== undefined || delaySeconds !== undefined || cover !== undefined) {
      const current = await behavior.getAwayGuardState();
      if (!current.available) unavailable('隐私锁屏只支持 macOS 14 及以上。');
      if (cover === 'custom' && !current.customImageDataUrl)
        throw new AppActionError('COVER_IMAGE_REQUIRED', '还没有自定义封面；请先执行 away.choose-cover，由用户选图。');
    }
    if (keepAwake !== undefined) await api().deviceLink.setKeepAwake(keepAwake);
    if (keepAwakeOnBattery !== undefined) await api().deviceLink.setKeepAwake(keepAwakeOnBattery, 'battery');
    if (delaySeconds !== undefined) await behavior.setAwayGuardDelay(delaySeconds);
    if (cover !== undefined) await behavior.setAwayGuardAppearance(cover);
    if (privacyLock !== undefined) await behavior.setAwayGuardEnabled(privacyLock);
    return readAway();
  },
  'away.choose-cover': async () => { await api().windowBehavior.chooseAwayGuardCustomImage(); return readAway(); },
  'away.clear-cover': async () => { await api().windowBehavior.clearAwayGuardCustomImage(); return readAway(); },
  'away.preview': async () => {
    const result = await api().windowBehavior.previewAwayGuard();
    if (!result.ok) throw new AppActionError('PREVIEW_UNAVAILABLE', `隐私锁屏预览没有启动：${result.reason}`);
  },
  'island.read': readIsland,
  'island.update': async (next) => {
    if (!island.isAgentIslandSupported()) unavailable('灵动岛只支持 macOS 14 及以上。');
    if (next.enabled !== undefined) requireApplied(await island.setAgentIslandEnabled(next.enabled));
    if (next.subtleReminders !== undefined) requireApplied(await island.setAgentIslandSubtleReminders(next.subtleReminders));
    if (next.liveActivity !== undefined) requireApplied(await island.setAgentIslandLiveActivity(next.liveActivity));
    if (next.mascotSkin !== undefined) requireApplied(await island.setAgentIslandMascotSkin(next.mascotSkin));
    if (next.soundEnabled !== undefined || next.soundVolume !== undefined || next.sounds) {
      const current = island.getAgentIslandSoundSettings();
      const sounds = Object.fromEntries(Object.entries(next.sounds ?? {})
        .map(([event, id]): [string, AgentIslandSoundChoice] => [event, { type: 'builtin', id: id as AgentIslandSoundId }]));
      requireApplied(await island.setAgentIslandSoundSettings({ enabled: next.soundEnabled ?? current.enabled,
        volume: next.soundVolume ?? current.volume, sounds: { ...current.sounds, ...sounds } }));
    }
    if (next.displayId === 'all') requireApplied(await island.setAgentIslandDisplayTarget({ mode: 'all' }));
    else if (next.displayId !== undefined) {
      const display = (await island.loadAgentIslandDisplayOptions()).find(({ id }) => id === next.displayId);
      if (!display) throw new AppActionError('DISPLAY_NOT_FOUND', '没有找到这个显示器，请重新读取。');
      requireApplied(await island.setAgentIslandDisplayTarget({ mode: 'display', displayId: display.id, displayName: display.name,
        displayIndex: display.index, displayInternal: display.internal, displayBounds: display.bounds }));
    }
    return readIsland();
  },
  'shortcuts.read': async () => api().appShortcuts.getState(),
  'shortcuts.set': async ({ id, combo }) => api().appShortcuts.setOverride(id as AppShortcutId, combo),
  'shortcuts.reset': async ({ id }) => id === 'all' ? api().appShortcuts.resetAll() : api().appShortcuts.clearOverride(id as AppShortcutId),
  'layout.reset': async () => requireApplied(await resetMainLayout()),
  'chat-appearance.read': async () => readChatAppearance(),
  'chat-appearance.update': async (next) => {
    if (next.userBubble !== undefined) {
      const bubble = parseUserBubblePreference(next.userBubble);
      if (bubble !== next.userBubble.toLowerCase()) throw new AppActionError('INVALID_COLOR', '气泡颜色只能是预设名或 #RRGGBB。');
      setDesktopUserBubblePreference(bubble);
    }
    if (next.layoutMode) chatLayoutPreference.setMode(next.layoutMode);
    if (next.widthPercent !== undefined) chatLayoutPreference.setWidth(next.widthPercent);
    if (next.draftInputPosition) chatLayoutPreference.setDraftInputPosition(next.draftInputPosition);
    if (next.selectionMenu) chatLayoutPreference.setSelectionMenuPlacement(next.selectionMenu);
    if (next.workerReports) chatLayoutPreference.setWorkerReports(next.workerReports);
    if (next.runningIndicator) runningIndicatorPreference.write(next.runningIndicator);
    if (next.mediaPreview) setMediaPreviewOpenPreference(next.mediaPreview);
    if (next.terminalPrefersCtrlShortcuts !== undefined) setTerminalPreferCtrlShortcuts(next.terminalPrefersCtrlShortcuts);
    if (next.vimMode !== undefined) setVimModeEnabled(next.vimMode);
    return readChatAppearance();
  },
  'wallpaper.import': async ({ file }) => {
    const appearance = api().appearanceSettings;
    if (!await appearance.importWallpaper(file)) throw new AppActionError('USER_CANCELLED', '用户没有选择图片。');
    requireApplied((await appearance.setPatch({ wallpaperId: 'custom' })).wallpaperId === 'custom');
  },
  'wallpaper.remove-custom': async () => { await api().appearanceSettings.removeWallpaper(); },
  'wallpaper.playlist': async (request) => api().appearanceSettings.wallpaperPlaylist(request),
  'themes.list-local': async () => {
    const { themes } = await api().localThemes.list();
    return themes.map(({ id, name, type }) => ({ id, name, type }));
  },
  'themes.remove-local': async ({ id }) => {
    const result = await api().localThemes.remove(id);
    if (!result.success) throw new AppActionError(result.code);
  },
  'new-task.read': async () => readNewTask(),
  'new-task.update': async ({ editor, defaultDirectory, defaultPermission }) => {
    const generation = getDataOwnerGeneration();
    const id = owner();
    const folder = defaultDirectory && await api().fsBrowse.statPath(defaultDirectory);
    if (folder && folder.kind !== 'dir') throw new AppActionError('FOLDER_NOT_FOUND', '没有找到这个文件夹，未做任何修改。');
    if (!isDataOwnerIdCurrent(generation)) throw new AppActionError('OWNER_SCOPE_CHANGED');
    if (editor !== undefined) setTaskEditor(id, editor);
    if (defaultDirectory !== undefined) setDefaultNewTaskWorkingDir(id, folder ? folder.resolvedPath : null);
    if (defaultPermission !== undefined) setNewChatDefaultPermissionMode(defaultPermission);
    return readNewTask();
  },
  'updates.read': async () => api().getAutoUpdateSettings(),
  'updates.update': async (next) => api().setAutoUpdateSettings(next),
  'background-service.read': async () => (api().hostSwitch ?? unavailable()).get(),
  'background-service.update': async ({ enabled }) => {
    const state = await (api().hostSwitch ?? unavailable()).set(enabled);
    return { ...state, effective: enabled ? '重启 Cindy 后开始切换，中途会提示重启一次电脑。' : '已关闭，不会切换。' };
  },
  'app.restart': async () => {
    setTimeout(() => { void (api().hostSwitch?.relaunch() ?? api().relaunchForChannelChange()); }, 1500);
    return { pending: true, message: '已安排重启，Cindy 即将关闭并重新打开；重启完成前不要说已经完成。' };
  },
  'updates.reset': async () => api().resetAutoUpdateSettings(),
};
