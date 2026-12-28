import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerIdCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';

const log = createLogger('useWechatBot');

const EMPTY_STATE: WechatBotState = {
  phase: 'disconnected',
  bound: false,
  queuedTasks: 0,
};

let cachedState: WechatBotState | null = null;
let cachedChannelSettings: WechatChannelSettingsState | null = null;
let cacheOwner = getDataOwnerGeneration();
subscribeDataOwnerGeneration(() => {
  cacheOwner = getDataOwnerGeneration();
  cachedState = null;
  cachedChannelSettings = null;
});

export interface UseWechatBotReturn {
  state: WechatBotState;
  channelSettings: WechatChannelSettingsState | null;
  unread?: 'pending' | 'failed';
  isAuthorizing: boolean;
  isUnbinding: boolean;
  isUpdatingWorkingDir: boolean;
  authorize: () => Promise<boolean>;
  cancelAuthorization: () => Promise<void>;
  unbind: () => Promise<boolean>;
  chooseWorkingDirectory: () => Promise<void>;
  resetWorkingDirectory: () => Promise<void>;
  setSyncDesktopReplies: (enabled: boolean) => Promise<boolean>;
  isUpdatingSyncDesktopReplies: boolean;
  setLongTaskProcessingNotice: (enabled: boolean) => Promise<boolean>;
  isUpdatingLongTaskProcessingNotice: boolean;
  setCompanion: (botId: string | null, options?: { allowReassign?: boolean }) => Promise<boolean>;
  isUpdatingCompanion: boolean;
}

type WechatBotApi = Window['electronAPI']['wechatBot'];
type WechatSwitch = 'syncDesktopReplies' | 'longTaskProcessingNotice';

function preserveWechatSwitches(
  next: WechatChannelSettingsState,
  previous: WechatChannelSettingsState | null,
): WechatChannelSettingsState {
  const syncDesktopReplies = next.syncDesktopReplies === undefined && typeof previous?.syncDesktopReplies === 'boolean'
    ? previous.syncDesktopReplies
    : next.syncDesktopReplies;
  const longTaskProcessingNotice = next.longTaskProcessingNotice === undefined && typeof previous?.longTaskProcessingNotice === 'boolean'
    ? previous.longTaskProcessingNotice
    : next.longTaskProcessingNotice;
  if (syncDesktopReplies === next.syncDesktopReplies && longTaskProcessingNotice === next.longTaskProcessingNotice) return next;
  return {
    ...next,
    ...(syncDesktopReplies !== undefined ? { syncDesktopReplies } : {}),
    ...(longTaskProcessingNotice !== undefined ? { longTaskProcessingNotice } : {}),
  };
}

export function useWechatBot(override?: WechatBotApi): UseWechatBotReturn {
  const { t } = useTranslation();
  const api = () => override ?? window.electronAPI.wechatBot;
  const [owner] = useState(getDataOwnerGeneration);
  if (cacheOwner !== getDataOwnerGeneration()) {
    cacheOwner = getDataOwnerGeneration();
    cachedState = null;
    cachedChannelSettings = null;
  }
  const [state, setState] = useState<WechatBotState>(() => (override ? null : cachedState) ?? EMPTY_STATE);
  const [channelSettings, setChannelSettings] = useState<WechatChannelSettingsState | null>(
    () => (override ? null : cachedChannelSettings),
  );
  const [unread, setUnread] = useState<UseWechatBotReturn['unread']>(override && 'pending');
  const [isAuthorizing, setIsAuthorizing] = useState(false);
  const [isUnbinding, setIsUnbinding] = useState(false);
  const [isUpdatingWorkingDir, setIsUpdatingWorkingDir] = useState(false);
  const [isUpdatingSyncDesktopReplies, setIsUpdatingSyncDesktopReplies] = useState(false);
  const [isUpdatingLongTaskProcessingNotice, setIsUpdatingLongTaskProcessingNotice] = useState(false);
  const [isUpdatingCompanion, setIsUpdatingCompanion] = useState(false);
  const pushVersionRef = useRef(0);
  const settingsVersionRef = useRef(0);
  const switchPushVersionsRef = useRef({ syncDesktopReplies: 0, longTaskProcessingNotice: 0 });
  const syncDesktopRepliesBusyRef = useRef(false);
  const longTaskProcessingNoticeBusyRef = useRef(false);
  const companionBusyRef = useRef(false);
  const applyChannelSettings = useCallback((
    next: WechatChannelSettingsState,
    toggle?: { field: WechatSwitch; enabled: boolean; version: number },
  ) => {
    // 新推送优先于回包里的同名字段。旧接口缺字段时仍需用本次保存的值补齐。
    if (toggle && next[toggle.field] !== undefined && switchPushVersionsRef.current[toggle.field] > toggle.version) {
      return;
    }
    const settingsChanged = toggle && settingsVersionRef.current !== toggle.version;
    settingsVersionRef.current += 1;
    setChannelSettings((previous) => {
      const base = settingsChanged && previous ? previous : preserveWechatSwitches(next, previous);
      const merged = toggle ? { ...base, [toggle.field]: next[toggle.field] ?? toggle.enabled } : base;
      if (!override) cachedChannelSettings = merged;
      return merged;
    });
  }, [override]);

  useEffect(() => {
    let cancelled = false;
    const unsubscribe = api().onStateChange((next) => {
      if (cancelled || !isDataOwnerIdCurrent(owner)) return;
      pushVersionRef.current += 1;
      if (!override) cachedState = next;
      setState(next);
      setUnread(undefined);
    });
    const unsubscribeSettings = api().onChannelSettingsChange?.((settings) => {
      if (cancelled || !isDataOwnerIdCurrent(owner)) return;
      applyChannelSettings(settings);
      if (settings.syncDesktopReplies !== undefined) {
        switchPushVersionsRef.current.syncDesktopReplies = settingsVersionRef.current;
      }
      if (settings.longTaskProcessingNotice !== undefined) {
        switchPushVersionsRef.current.longTaskProcessingNotice = settingsVersionRef.current;
      }
    });
    const initialPushVersion = pushVersionRef.current;
    const initialSettingsVersion = settingsVersionRef.current;
    const requestOwner = getDataOwnerGeneration();
    void Promise.all([
      api().getState(),
      api().getChannelSettings(),
    ])
      .then(([nextState, nextChannelSettings]) => {
        if (cancelled || !isDataOwnerIdCurrent(requestOwner)) return;
        if (pushVersionRef.current === initialPushVersion) {
          if (!override) cachedState = nextState;
          setState(nextState);
          setUnread(undefined);
        }
        if (settingsVersionRef.current === initialSettingsVersion) {
          if (!override) cachedChannelSettings = nextChannelSettings;
          setChannelSettings(nextChannelSettings);
        }
      })
      .catch(() => {
        if (cancelled) return;
        if (override && pushVersionRef.current === initialPushVersion) setUnread('failed');
        log.error('failed to load personal WeChat state');
      });
    return () => {
      cancelled = true;
      unsubscribe();
      unsubscribeSettings?.();
    };
  }, [applyChannelSettings, owner, override]);

  const authorize = useCallback(async (): Promise<boolean> => {
    if (isAuthorizing) return false;
    setIsAuthorizing(true);
    try {
      await api().authorize();
      return true;
    } catch {
      log.error('failed to start personal WeChat authorization');
      toast.error(t('settings.wechatBot.toasts.authorizeFailed'));
      return false;
    } finally {
      setIsAuthorizing(false);
    }
  }, [isAuthorizing, t]);

  const cancelAuthorization = useCallback(async (): Promise<void> => {
    try {
      await api().cancelAuthorization();
    } catch {
      log.error('failed to cancel personal WeChat authorization');
      toast.error(t('settings.wechatBot.toasts.cancelFailed'));
    }
  }, [t]);

  const unbind = useCallback(async (): Promise<boolean> => {
    if (isUnbinding) return false;
    setIsUnbinding(true);
    try {
      await api().unbind();
      toast.success(t('settings.wechatBot.toasts.unbound'));
      return true;
    } catch {
      log.error('failed to unbind personal WeChat');
      toast.error(t('settings.wechatBot.toasts.unbindFailed'));
      return false;
    } finally {
      setIsUnbinding(false);
    }
  }, [isUnbinding, t]);

  const chooseWorkingDirectory = useCallback(async (): Promise<void> => {
    if (isUpdatingWorkingDir || !isDataOwnerIdCurrent(owner)) return;
    const requestOwner = getDataOwnerGeneration();
    setIsUpdatingWorkingDir(true);
    try {
      const result = await api().chooseWorkingDirectory();
      if (!isDataOwnerGenerationCurrent(requestOwner)) return;
      if (result.state) applyChannelSettings(result.state);
      if (!result.canceled) toast.success(t('settings.wechatBot.toasts.workingDirSaved'));
    } catch {
      log.error('failed to choose personal WeChat working directory');
      toast.error(t('settings.wechatBot.toasts.workingDirFailed'));
    } finally {
      setIsUpdatingWorkingDir(false);
    }
  }, [applyChannelSettings, isUpdatingWorkingDir, owner, t]);

  const resetWorkingDirectory = useCallback(async (): Promise<void> => {
    if (isUpdatingWorkingDir || !isDataOwnerIdCurrent(owner)) return;
    const requestOwner = getDataOwnerGeneration();
    setIsUpdatingWorkingDir(true);
    try {
      const state = await api().resetWorkingDirectory();
      if (!isDataOwnerGenerationCurrent(requestOwner)) return;
      applyChannelSettings(state);
      toast.success(t('settings.wechatBot.toasts.workingDirReset'));
    } catch {
      log.error('failed to reset personal WeChat working directory');
      toast.error(t('settings.wechatBot.toasts.workingDirFailed'));
    } finally {
      setIsUpdatingWorkingDir(false);
    }
  }, [applyChannelSettings, isUpdatingWorkingDir, owner, t]);

  const setSyncDesktopReplies = useCallback(async (enabled: boolean): Promise<boolean> => {
    if (syncDesktopRepliesBusyRef.current || !channelSettings || !isDataOwnerIdCurrent(owner)) return false;
    const setter = api().setSyncDesktopReplies;
    if (!setter) return false;
    const requestOwner = getDataOwnerGeneration();
    const version = settingsVersionRef.current;
    syncDesktopRepliesBusyRef.current = true;
    setIsUpdatingSyncDesktopReplies(true);
    try {
      const raw = await setter(enabled);
      if (!isDataOwnerGenerationCurrent(requestOwner)) return false;
      applyChannelSettings(raw, { field: 'syncDesktopReplies', enabled, version });
      return true;
    } catch {
      log.error('failed to update personal WeChat desktop reply sync');
      toast.error(t('settings.wechatBot.toasts.syncDesktopRepliesFailed'));
      return false;
    } finally {
      syncDesktopRepliesBusyRef.current = false;
      setIsUpdatingSyncDesktopReplies(false);
    }
  }, [applyChannelSettings, channelSettings, owner, t]);

  const setLongTaskProcessingNotice = useCallback(async (enabled: boolean): Promise<boolean> => {
    if (longTaskProcessingNoticeBusyRef.current || !channelSettings || !isDataOwnerIdCurrent(owner)) return false;
    const setter = api().setLongTaskProcessingNotice;
    const unsupported = () => {
      toast.error(t('chat.remoteError.REMOTE_AGENT_PEER_TOO_OLD'));
      return false;
    };
    if (!setter) return unsupported();
    const requestOwner = getDataOwnerGeneration();
    const version = settingsVersionRef.current;
    longTaskProcessingNoticeBusyRef.current = true;
    setIsUpdatingLongTaskProcessingNotice(true);
    try {
      const raw = await setter(enabled);
      if (!isDataOwnerGenerationCurrent(requestOwner)) return false;
      if (raw.longTaskProcessingNotice === undefined && channelSettings.longTaskProcessingNotice === undefined) {
        return unsupported();
      }
      applyChannelSettings(raw, { field: 'longTaskProcessingNotice', enabled, version });
      return true;
    } catch (error) {
      if (!isDataOwnerGenerationCurrent(requestOwner)) return false;
      if (extractIpcError(error)?.code === 'UNSUPPORTED_CAPABILITY'
        || (error instanceof Error && error.message.includes('No handler registered'))) return unsupported();
      log.error('failed to update personal WeChat long-task processing notice');
      toast.error(t('settings.wechatBot.toasts.longTaskProcessingNoticeFailed'));
      return false;
    } finally {
      longTaskProcessingNoticeBusyRef.current = false;
      setIsUpdatingLongTaskProcessingNotice(false);
    }
  }, [applyChannelSettings, channelSettings, owner, t]);

  const setCompanion = useCallback(async (botId: string | null, options?: { allowReassign?: boolean }): Promise<boolean> => {
    if (companionBusyRef.current || !channelSettings || !isDataOwnerIdCurrent(owner)) return false;
    const requestOwner = getDataOwnerGeneration();
    companionBusyRef.current = true;
    setIsUpdatingCompanion(true);
    try {
      const raw = options?.allowReassign
        ? await api().setCompanion(botId, options)
        : await api().setCompanion(botId);
      if (!isDataOwnerGenerationCurrent(requestOwner)) return false;
      applyChannelSettings(raw);
      return true;
    } catch {
      toast.error(t('settings.wechatBot.companion.updateFailed'));
      return false;
    } finally {
      companionBusyRef.current = false;
      setIsUpdatingCompanion(false);
    }
  }, [applyChannelSettings, channelSettings, owner, t]);

  return {
    state,
    channelSettings,
    unread,
    isAuthorizing,
    isUnbinding,
    isUpdatingWorkingDir,
    authorize,
    cancelAuthorization,
    unbind,
    chooseWorkingDirectory,
    resetWorkingDirectory,
    setSyncDesktopReplies,
    isUpdatingSyncDesktopReplies,
    setLongTaskProcessingNotice,
    isUpdatingLongTaskProcessingNotice,
    setCompanion,
    isUpdatingCompanion,
  };
}

export const __testing = {
  resetCache(): void {
    cachedState = null;
    cachedChannelSettings = null;
    cacheOwner = getDataOwnerGeneration();
  },
  getCache(): {
    state: WechatBotState | null;
    channelSettings: WechatChannelSettingsState | null;
  } {
    return {
      state: cachedState,
      channelSettings: cachedChannelSettings,
    };
  },
};
