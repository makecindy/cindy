import { createXboxGamepadDefaultSettings, emptyGamepadDevice } from '../../../src/shared/xboxGamepad';
import {
  WORKLOUDER_CODEX_EMPTY_DEVICE_STATE,
  createWorkLouderCodexDefaultSettings,
} from '../../../src/shared/workLouderCodex';
import {
  getEffectiveAppShortcuts,
  type AppShortcutCombo,
  type AppShortcutId,
  type AppShortcutOverrides,
} from '../../../src/shared/appShortcuts';
import { EMPTY_WAYLAND_GLOBAL_SHORTCUTS_STATUS } from '../../../src/shared/waylandGlobalShortcuts';

const noop = () => {};

let overrides: AppShortcutOverrides = {
  'toggle-task-pin': {
    code: 'KeyP',
    meta: true,
    ctrl: false,
    alt: true,
    shift: false,
  },
};
const listeners = new Set<() => void>();

export function resetFixtureShortcuts() {
  overrides = {
    'toggle-task-pin': {
      code: 'KeyP',
      meta: true,
      ctrl: false,
      alt: true,
      shift: false,
    },
  };
  listeners.forEach((l) => l());
}

export function setFixtureShortcutOverride(id: AppShortcutId, combo: AppShortcutCombo | null) {
  overrides = { ...overrides, [id]: combo };
  listeners.forEach((l) => l());
  return Promise.resolve({ overrides });
}

export function clearFixtureShortcutOverride(id: AppShortcutId) {
  const next = { ...overrides };
  delete next[id];
  overrides = next;
  listeners.forEach((l) => l());
  return Promise.resolve({ overrides });
}

export function resetAllFixtureShortcuts() {
  overrides = {};
  listeners.forEach((l) => l());
  return Promise.resolve({ overrides });
}

export const getAppShortcutCombos = (id: AppShortcutId) =>
  getEffectiveAppShortcuts(overrides, 'darwin').get(id) ?? [];
export const getAppShortcutOverrides = () => overrides;
export const getAppShortcutGlobalFailures = (): AppShortcutId[] => [];
export const getVoiceShortcutCombos = (): AppShortcutCombo[] => [];
export const getAppShortcutPlatform = () => 'darwin';
export const getAppShortcutLinuxX11 = () => false;
export const getWaylandGlobalShortcutsStatus = () => EMPTY_WAYLAND_GLOBAL_SHORTCUTS_STATUS;
export const subscribeAppShortcuts = (cb: () => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

export const getVoiceInputSettings = () => ({ shortcut: null });

export const useCCSessions = () => ({
  sessions: [
    {
      id: 'sess-1',
      title: '桌面端快捷键与设置页重设计',
      status: 'active',
      workingDir: '/Users/dash/Code/Cindy/cindy',
      updatedAt: '2026-12-01T14:00:00.000Z',
    },
    {
      id: 'sess-2',
      title: 'Task Inbox 收件箱交互梳理',
      status: 'active',
      workingDir: '/Users/dash/Code/Cindy/cindy',
      updatedAt: '2026-12-01T12:30:00.000Z',
    },
  ],
});

export const useRemoteProjectSessions = () => [];
export const useRemoteDevices = () => [];
export const useRemoteBootstrapFailedDeviceIds = () => new Set<string>();
export const useRemoteBootstrapLoadingDeviceIds = () => new Set<string>();
export const requestRemoteSessionStatus = noop;
export const getSessionDeviceId = () => undefined;
export const isRemoteDeviceMarkedDisconnected = () => false;
export const remoteProjectsStore = {
  getDeviceName: () => undefined,
  getDeviceSessions: () => [],
  getSessionOrigin: () => undefined,
  findSession: () => undefined,
};

export const useXboxGamepad = () => ({
  state: {
    connectionStatus: 'not-detected',
    devicePresent: false,
    deviceName: null,
    device: emptyGamepadDevice('xbox'),
    settings: createXboxGamepadDefaultSettings(),
  },
  loading: false,
  saving: false,
  error: null,
  setSettings: noop,
  resetSettings: noop,
  reload: noop,
});

export const useWorkLouderCodex = () => ({
  state: {
    connectionStatus: 'not-detected',
    connectionReason: null,
    devicePresent: false,
    device: { ...WORKLOUDER_CODEX_EMPTY_DEVICE_STATE },
    settings: createWorkLouderCodexDefaultSettings('codex-micro'),
    agentSlots: [],
    taskOptions: [],
    agentSlotCount: 6,
  },
  loading: false,
  saving: false,
  error: null,
  setSettings: noop,
  resetSettings: noop,
  openInputMonitoringSettings: noop,
  reload: noop,
});

export const useSkillhub = () => ({ skills: [], bootstrapped: true, refresh: noop });
