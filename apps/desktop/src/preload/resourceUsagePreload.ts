/** 资源用量窗口专用 preload：只暴露窗口 chrome、外观、快捷键、进程采样与本机常驻清单能力。 */

import { contextBridge, ipcRenderer } from 'electron';

import { createAppearanceSnapshotBridge } from './appearanceSnapshot';
import {
  HOST_DAEMONS_CHANGED_EVENT,
  HOST_DAEMONS_DELETE_CHANNEL,
  HOST_DAEMONS_REFRESH_CHANNEL,
  HOST_DAEMONS_RUN_CHANNEL,
  HOST_DAEMONS_STOP_CHANNEL,
  HOST_DAEMONS_SUBSCRIBE_CHANNEL,
  HOST_DAEMONS_UNSUBSCRIBE_CHANNEL,
  type HostDaemonActionRequest,
  type HostDaemonsUpdate,
} from '../shared/hostDaemons';
import type { LocalThemesResult } from '../shared/local-themes';
import { DEFAULT_LOCALE, SUPPORTED_LOCALES, type SupportedLocale } from '../shared/locale';
import {
  PROCESS_MONITOR_SAMPLE_CHANNEL,
  PROCESS_MONITOR_SUBSCRIBE_CHANNEL,
  PROCESS_MONITOR_TERMINATE_CHANNEL,
  PROCESS_MONITOR_UNSUBSCRIBE_CHANNEL,
  type ProcessMonitorSample,
  type TerminateAgentProcessRequest,
  type TerminateAgentProcessResult,
} from '../shared/processMonitor';
import {
  RESOURCE_USAGE_WINDOW_CLOSE_CHANNEL,
  RESOURCE_USAGE_WINDOW_PRESENTATION_READY_CHANNEL,
  RESOURCE_USAGE_WINDOW_RENDERER_READY_CHANNEL,
  RESOURCE_USAGE_WINDOW_LOCALE_CHANGED_CHANNEL,
  RESOURCE_USAGE_WINDOW_SAMPLING_ACTIVE_CHANNEL,
} from '../shared/resourceUsageWindow';

type ApplicationMenuLocale = SupportedLocale;

function onPayload<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T): void => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

// This window is created hidden. Capture the initial main broadcast before the
// lazy renderer entry loads, then replay it to late/HMR subscribers.
let windowHidden = true;
onPayload<boolean>('window-hidden-change', (hidden) => {
  windowHidden = hidden;
});

function readPreferredSystemLocale(): ApplicationMenuLocale {
  try {
    const value = ipcRenderer.sendSync('app-locale:get-preferred-system-locale-sync');
    return typeof value === 'string' && (SUPPORTED_LOCALES as readonly string[]).includes(value)
      ? value as ApplicationMenuLocale
      : DEFAULT_LOCALE;
  } catch {
    return DEFAULT_LOCALE;
  }
}

const appearanceSnapshot = createAppearanceSnapshotBridge({ wallpaperAssets: true });

const fanOutFullscreenChange = (cb: (isFullscreen: boolean) => void): (() => void) =>
  onPayload('fullscreen-change', cb);

contextBridge.exposeInMainWorld('electronAPI', {
  platform: process.platform,
  onWindowHiddenChange: (cb: (hidden: boolean) => void): (() => void) => {
    const off = onPayload('window-hidden-change', cb);
    cb(windowHidden);
    return off;
  },
  preferredSystemLocale: readPreferredSystemLocale(),
  windowMinimize: (): void => ipcRenderer.send('window-minimize'),
  windowMaximize: (): void => ipcRenderer.send('window-maximize'),
  onWindowMaximizedChange: (cb: (isMaximized: boolean) => void): (() => void) =>
    onPayload('window-maximized-change', cb),
  getWindowMaximizedState: (): Promise<boolean> =>
    ipcRenderer.invoke('get-window-maximized-state'),
  windowClose: (): void => ipcRenderer.send('window-close'),
  logToMain: (
    level: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal',
    scope: string,
    msg: string,
  ): void => ipcRenderer.send('renderer:log', level, scope, msg),
  appearanceSettings: appearanceSnapshot,
  localThemes: {
    listSync: (): LocalThemesResult => {
      try {
        return ipcRenderer.sendSync('local-themes:list-sync') as LocalThemesResult;
      } catch (error) {
        return { success: false, error: String(error), themes: [], diagnostics: [] };
      }
    },
    onChanged: (cb: (payload: LocalThemesResult) => void): (() => void) =>
      onPayload('local-themes:changed', cb),
  },
  appShortcuts: {
    getState: (): { overrides: Record<string, unknown>; platform: string } =>
      ipcRenderer.sendSync('app-shortcuts:get'),
    onChanged: (cb: (payload: { overrides?: Record<string, unknown> }) => void): (() => void) =>
      onPayload('app-shortcuts:changed', cb),
  },
  theme: {
    applyVibrancy: (familyId: string, isDark: boolean): void => {
      ipcRenderer.send('theme:apply-vibrancy', { familyId, isDark });
    },
  },
  // macOS 原生全屏时红绿灯会隐藏；资源窗口自己的标题栏据此撤销左侧让位。
  onFullscreenChange: fanOutFullscreenChange,
  getFullscreenState: (): Promise<boolean> => ipcRenderer.invoke('get-fullscreen-state'),
  // 资源监视器是独立 renderer，localStorage 默认是空的。没有这条主进程线索时，
  // 首启亮色门会把已登录用户的暗色主题锁成浅色。
  authHasPersistedSessionHintSync: (): boolean =>
    ipcRenderer.sendSync('auth:has-persisted-session-hint-sync') === true,
  resourceUsageWindow: {
    close: (): Promise<void> => ipcRenderer.invoke(RESOURCE_USAGE_WINDOW_CLOSE_CHANNEL),
    rendererReady: (): Promise<void> =>
      ipcRenderer.invoke(RESOURCE_USAGE_WINDOW_RENDERER_READY_CHANNEL),
    presentationReady: (): Promise<void> =>
      ipcRenderer.invoke(RESOURCE_USAGE_WINDOW_PRESENTATION_READY_CHANNEL),
    onSamplingActiveChanged: (cb: (active: boolean) => void): (() => void) =>
      onPayload(RESOURCE_USAGE_WINDOW_SAMPLING_ACTIVE_CHANNEL, cb),
    onLocaleChanged: (cb: (locale: SupportedLocale) => void): (() => void) =>
      onPayload(RESOURCE_USAGE_WINDOW_LOCALE_CHANGED_CHANNEL, cb),
  },
  // 「本机常驻」页签：归属判定与停止/删除授权都在 main，这里只转发 id。清单只有一个来源 ——
  // 一轮更新：可见时订阅，main 按自己的节奏一轮轮做，每轮把清单推来。
  hostDaemons: {
    refresh: (): Promise<HostDaemonsUpdate> => ipcRenderer.invoke(HOST_DAEMONS_REFRESH_CHANNEL),
    stop: (request: HostDaemonActionRequest): Promise<{ ok: true }> =>
      ipcRenderer.invoke(HOST_DAEMONS_STOP_CHANNEL, request),
    run: (request: HostDaemonActionRequest): Promise<{ ok: true }> =>
      ipcRenderer.invoke(HOST_DAEMONS_RUN_CHANNEL, request),
    remove: (request: HostDaemonActionRequest): Promise<{ ok: true }> =>
      ipcRenderer.invoke(HOST_DAEMONS_DELETE_CHANNEL, request),
    subscribe: (): Promise<HostDaemonsUpdate> => ipcRenderer.invoke(HOST_DAEMONS_SUBSCRIBE_CHANNEL),
    unsubscribe: (): Promise<void> => ipcRenderer.invoke(HOST_DAEMONS_UNSUBSCRIBE_CHANNEL),
    onChanged: (cb: (update: HostDaemonsUpdate) => void): (() => void) =>
      onPayload(HOST_DAEMONS_CHANGED_EVENT, cb),
  },
  processMonitor: {
    subscribe: (): Promise<void> => ipcRenderer.invoke(PROCESS_MONITOR_SUBSCRIBE_CHANNEL),
    unsubscribe: (): Promise<void> => ipcRenderer.invoke(PROCESS_MONITOR_UNSUBSCRIBE_CHANNEL),
    terminate: (request: TerminateAgentProcessRequest): Promise<TerminateAgentProcessResult> =>
      ipcRenderer.invoke(PROCESS_MONITOR_TERMINATE_CHANNEL, request),
    onSample: (cb: (sample: ProcessMonitorSample) => void): (() => void) =>
      onPayload(PROCESS_MONITOR_SAMPLE_CHANNEL, cb),
  },
});
