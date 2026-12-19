import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerIdCurrent,
} from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { setFeishuNotificationsEnabled } from '@/hooks/useFeishuNotificationSettings';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import { isFeishuAppId } from '../../shared/feishuAppId';

const log = createLogger('useFeishuBot');

export type FeishuBotStatus =
  'idle' | 'testing' | 'connected' | 'reconnecting' | 'conflict' | 'error';

export type FeishuBotService = 'feishu' | 'lark';

export interface UseFeishuBotReturn {
  service: FeishuBotService;
  setService: (service: FeishuBotService) => void;
  appId: string;
  setAppId: (v: string) => void;
  appSecret: string;
  setAppSecret: (v: string) => void;

  status: FeishuBotStatus;
  errorMessage: string | null;
  hasSavedCreds: boolean;
  hasLoadedState: boolean;
  ownerOpenId: string | null;

  validationError: string | null;

  isSaving: boolean;
  isClearing: boolean;
  isReconnecting: boolean;
  saveSuccess: boolean;

  lifecycleAnnouncement: boolean;
  setLifecycleAnnouncement: (enabled: boolean) => void;

  save: () => Promise<boolean>;
  reconnect: () => Promise<boolean>;
  clear: () => Promise<void>;
}

interface FeishuBotCache {
  service: FeishuBotService;
  appId: string;
  appSecret: string;
  status: FeishuBotStatus;
  errorMessage: string | null;
  hasSavedCreds: boolean;
  ownerOpenId: string | null;
  lifecycleAnnouncement: boolean;
}
let credentialRevision = 0;
const cacheListeners = new Set<(next: FeishuBotCache) => void>();
let cachedState: FeishuBotCache | null = null;
subscribeDataOwnerGeneration(() => {
  cachedState = null;
});

export function useFeishuBot(): UseFeishuBotReturn {
  const { t } = useTranslation();
  const [owner] = useState(getDataOwnerGeneration);
  const [service, setServiceState] = useState<FeishuBotService>(
    () => cachedState?.service ?? 'feishu',
  );
  const [appId, setAppIdState] = useState(() => cachedState?.appId ?? '');
  const [appSecret, setAppSecret] = useState(() => cachedState?.appSecret ?? '');
  const [status, setStatus] = useState<FeishuBotStatus>(() => cachedState?.status ?? 'idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(
    () => cachedState?.errorMessage ?? null,
  );
  const [hasSavedCreds, setHasSavedCreds] = useState(() => cachedState?.hasSavedCreds ?? false);
  const [hasLoadedState, setHasLoadedState] = useState(false);
  const [ownerOpenId, setOwnerOpenId] = useState<string | null>(
    () => cachedState?.ownerOpenId ?? null,
  );
  const [lifecycleAnnouncement, setLifecycleAnnouncementState] = useState(
    () => cachedState?.lifecycleAnnouncement ?? true,
  );

  const [validationError, setValidationError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isClearing, setIsClearing] = useState(false);
  const [isReconnecting, setIsReconnecting] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const saveSuccessTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reloadRequestVersionRef = useRef(0);
  const lifecycleWriteVersionRef = useRef(0);
  const statusPushVersionRef = useRef(0);
  const latestStatusPushRef = useRef<{
    status: FeishuBotStatus;
    errorMessage: string | null;
    ownerOpenId: string | null;
  } | null>(null);

  const reloadState = useCallback(async (broadcast = false): Promise<FeishuBotStatus | undefined> => {
    if (!isDataOwnerIdCurrent(owner)) return;
    const requestOwner = getDataOwnerGeneration();
    const revision = credentialRevision;
    const reloadRequestVersion = ++reloadRequestVersionRef.current;
    const statusPushVersion = statusPushVersionRef.current;
    try {
      const state = await window.electronAPI.feishuBot.getState();
      if (
        !isDataOwnerGenerationCurrent(requestOwner) ||
        revision !== credentialRevision ||
        reloadRequestVersion !== reloadRequestVersionRef.current
      ) return;
      const nextAppId = state.appId ?? '';
      const nextAppSecret = state.appSecret ?? '';
      const nextService: FeishuBotService = state.service === 'lark' ? 'lark' : 'feishu';
      const newerStatusPush =
        statusPushVersionRef.current !== statusPushVersion ? latestStatusPushRef.current : null;
      const nextStatus = newerStatusPush?.status ?? state.status;
      const nextErrorMessage = newerStatusPush
        ? newerStatusPush.errorMessage
        : (state.error ?? null);
      const nextOwnerOpenId = newerStatusPush ? newerStatusPush.ownerOpenId : state.ownerOpenId;
      setStatus(nextStatus);
      setServiceState(nextService);
      setHasSavedCreds(state.hasSecret);
      setOwnerOpenId(nextOwnerOpenId);
      setErrorMessage(nextErrorMessage);
      setLifecycleAnnouncementState(state.lifecycleAnnouncement);
      if (state.appId) {
        setAppIdState(state.appId);
      }
      if (state.appSecret) {
        setAppSecret(state.appSecret);
      }
      const nextCache: FeishuBotCache = {
        service: nextService,
        appId: nextAppId || cachedState?.appId || '',
        appSecret: nextAppSecret || cachedState?.appSecret || '',
        status: nextStatus,
        errorMessage: nextErrorMessage,
        hasSavedCreds: state.hasSecret,
        ownerOpenId: nextOwnerOpenId,
        lifecycleAnnouncement: state.lifecycleAnnouncement,
      };
      if (broadcast) {
        publishCachedState(nextCache);
      } else {
        cachedState = nextCache;
      }
      return nextStatus;
    } catch (err) {
      if (!isDataOwnerGenerationCurrent(requestOwner)) return;
      const msg = err instanceof Error ? err.message : String(err);
      log.error('getState failed:', msg);
    } finally {
      if (isDataOwnerIdCurrent(owner)) setHasLoadedState(true);
    }
  }, [owner]);

  useEffect(() => {
    const syncFromCache = (next: FeishuBotCache) => {
      if (!isDataOwnerIdCurrent(owner)) return;
      setStatus(next.status);
      setServiceState(next.service);
      setHasSavedCreds(next.hasSavedCreds);
      setOwnerOpenId(next.ownerOpenId);
      setErrorMessage(next.errorMessage);
      setLifecycleAnnouncementState(next.lifecycleAnnouncement);
    };
    cacheListeners.add(syncFromCache);
    return () => {
      cacheListeners.delete(syncFromCache);
    };
  }, [owner]);

  useEffect(() => {
    const unsub = window.electronAPI.feishuBot.onStatusChange((update) => {
      if (!isDataOwnerIdCurrent(owner)) return;
      const nextErrorMessage = update.error ?? null;
      statusPushVersionRef.current += 1;
      latestStatusPushRef.current = {
        status: update.status,
        errorMessage: nextErrorMessage,
        ownerOpenId: update.ownerOpenId,
      };
      setStatus(update.status);
      setErrorMessage(nextErrorMessage);
      setOwnerOpenId(update.ownerOpenId);
      if (cachedState) {
        cachedState = {
          ...cachedState,
          status: update.status,
          errorMessage: nextErrorMessage,
          ownerOpenId: update.ownerOpenId,
        };
      }
    });
    return unsub;
  }, [owner]);

  useEffect(() => {
    void reloadState();
  }, [reloadState]);

  useEffect(() => {
    const unsub = window.electronAPI.feishuBot.onRegistrationStatus((payload) => {
      if (!isDataOwnerIdCurrent(owner) || payload.status !== 'success') return;
      if (payload.appId) {
        setAppIdState(payload.appId);
      }
      if (payload.ownerOpenId) {
        setOwnerOpenId(payload.ownerOpenId);
      }
      setHasSavedCreds(true);
      if (cachedState) {
        cachedState = {
          ...cachedState,
          appId: payload.appId ?? cachedState.appId,
          ownerOpenId: payload.ownerOpenId ?? cachedState.ownerOpenId,
          hasSavedCreds: true,
        };
      }
      void reloadState();
    });
    return unsub;
  }, [owner, reloadState]);

  const setAppId = useCallback(
    (v: string) => {
      setAppIdState(v);
      setValidationError(null);
      if (saveSuccess) setSaveSuccess(false);
    },
    [saveSuccess],
  );

  const save = useCallback(async () => {
    if (isSaving || !isDataOwnerIdCurrent(owner)) return false;
    const trimmedAppId = appId.trim();
    const trimmedSecret = appSecret.trim();

    if (!trimmedAppId || !trimmedSecret) {
      setValidationError(t('logic.validation.feishuFieldsRequired'));
      return false;
    }
    if (!isFeishuAppId(trimmedAppId)) {
      setValidationError(t('logic.validation.feishuAppIdFormat'));
      return false;
    }

    setValidationError(null);
    setIsSaving(true);
    const requestOwner = getDataOwnerGeneration();

    try {
      const { verdict } = await window.electronAPI.feishuBot.save({
        appId: trimmedAppId,
        appSecret: trimmedSecret,
        service,
      });

      if (!isDataOwnerGenerationCurrent(requestOwner)) return false;
      if (verdict === 'connected' || verdict === 'pending') credentialRevision += 1;
      if (verdict !== 'connected') {
        await reloadState(true);
        if (!isDataOwnerGenerationCurrent(requestOwner)) return false;
      }

      if (verdict === 'connected') {
        setStatus('connected');
        setHasSavedCreds(true);
        setSaveSuccess(true);
        publishCachedState({
          service,
          appId: trimmedAppId,
          appSecret: trimmedSecret,
          status: 'connected',
          errorMessage: null,
          hasSavedCreds: true,
          ownerOpenId: cachedState?.ownerOpenId ?? null,
          lifecycleAnnouncement: cachedState?.lifecycleAnnouncement ?? true,
        });
        toast.success(t('logic.toasts.feishuBotConnected'));
        if (saveSuccessTimerRef.current) clearTimeout(saveSuccessTimerRef.current);
        saveSuccessTimerRef.current = setTimeout(() => setSaveSuccess(false), 2500);
        return true;
      }

      if (verdict === 'pending') {
        return true;
      }

      if (verdict === 'conflict') {
        toast.error(t('logic.toasts.feishuBotConflict'));
        return false;
      }

      toast.error(t('logic.toasts.feishuBotConnectFailed'));
      return false;
    } catch (err) {
      if (!isDataOwnerGenerationCurrent(requestOwner)) return false;
      const msg = err instanceof Error ? err.message : String(err);
      setStatus('error');
      toast.error(t('logic.toasts.feishuBotSaveFailed', { message: msg }));
      return false;
    } finally {
      setIsSaving(false);
    }
  }, [appId, appSecret, isSaving, owner, reloadState, service, t]);

  const clear = useCallback(async () => {
    if (isClearing || !isDataOwnerIdCurrent(owner)) return;
    const requestOwner = getDataOwnerGeneration();
    setIsClearing(true);
    try {
      await window.electronAPI.feishuBot.clear();
      if (!isDataOwnerGenerationCurrent(requestOwner)) return;
      credentialRevision += 1;
      setHasSavedCreds(false);
      setOwnerOpenId(null);
      setAppIdState('');
      setAppSecret('');
      setStatus('idle');
      setErrorMessage(null);
      publishCachedState({
        service,
        appId: '',
        appSecret: '',
        status: 'idle',
        errorMessage: null,
        hasSavedCreds: false,
        ownerOpenId: null,
        lifecycleAnnouncement: cachedState?.lifecycleAnnouncement ?? true,
      });
      setFeishuNotificationsEnabled(false);
      toast.success(t('logic.toasts.feishuBotCleared'));
    } catch (err) {
      if (!isDataOwnerGenerationCurrent(requestOwner)) return;
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(t('logic.toasts.feishuBotClearFailed', { message: msg }));
    } finally {
      setIsClearing(false);
    }
  }, [isClearing, owner, service, t]);

  const reconnect = useCallback(async () => {
    if (isReconnecting || isClearing || !isDataOwnerIdCurrent(owner)) return false;
    const requestOwner = getDataOwnerGeneration();
    const revision = credentialRevision;
    const isCurrent = () =>
      revision === credentialRevision && isDataOwnerGenerationCurrent(requestOwner);
    setIsReconnecting(true);
    const pushVersion = statusPushVersionRef.current;
    try {
      const { verdict } = await window.electronAPI.feishuBot.reconnect();
      if (!isCurrent()) return false;
      const refreshedStatus = await reloadState(true);
      if (!isCurrent()) return false;
      const liveStatus =
        refreshedStatus ??
        (statusPushVersionRef.current !== pushVersion
          ? (latestStatusPushRef.current?.status ?? verdict)
          : verdict);
      if (!refreshedStatus && statusPushVersionRef.current === pushVersion) {
        setStatus(liveStatus);
        setErrorMessage(null);
        if (cachedState) publishCachedState({ ...cachedState, status: liveStatus, errorMessage: null });
      }
      if (liveStatus === 'connected') {
        toast.success(t('logic.toasts.feishuBotReconnected'));
        return true;
      }
      return false;
    } catch (err) {
      if (!isCurrent()) return false;
      const msg = err instanceof Error ? err.message : String(err);
      log.error('reconnect failed:', msg);
      const pushedStatus = latestStatusPushRef.current?.status;
      if (
        statusPushVersionRef.current === pushVersion ||
        pushedStatus === 'testing' ||
        pushedStatus === 'reconnecting'
      ) {
        const message = t(
          mapIpcErrorToI18nKey(err, { fallback: 'logic.toasts.feishuBotReconnectFailed' }),
        );
        setStatus('error');
        setErrorMessage(message);
        if (cachedState) cachedState = { ...cachedState, status: 'error', errorMessage: message };
      }
      return false;
    } finally {
      setIsReconnecting(false);
    }
  }, [isClearing, isReconnecting, owner, reloadState, t]);

  const setLifecycleAnnouncement = useCallback((enabled: boolean) => {
    if (!isDataOwnerIdCurrent(owner)) return;
    const requestOwner = getDataOwnerGeneration();
    const version = ++lifecycleWriteVersionRef.current;
    void window.electronAPI.feishuBot.setLifecycleAnnouncement(enabled).then((result) => {
      if (!isDataOwnerGenerationCurrent(requestOwner) || version !== lifecycleWriteVersionRef.current) return;
      if (!result.ok) {
        toast.error(t('ipcError.INTERNAL'));
        return;
      }
      setLifecycleAnnouncementState(enabled);
      if (cachedState) publishCachedState({ ...cachedState, lifecycleAnnouncement: enabled });
    }).catch((err) => {
      if (!isDataOwnerGenerationCurrent(requestOwner) || version !== lifecycleWriteVersionRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      log.error('setLifecycleAnnouncement failed:', msg);
      toast.error(t(mapIpcErrorToI18nKey(err, { fallback: 'ipcError.INTERNAL' })));
    });
  }, [owner, t]);

  const setService = useCallback(
    (nextService: FeishuBotService) => {
      setServiceState(nextService);
      setValidationError(null);
      if (saveSuccess) setSaveSuccess(false);
    },
    [saveSuccess],
  );

  return {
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
    lifecycleAnnouncement,
    setLifecycleAnnouncement,
    validationError,
    isSaving,
    isClearing,
    isReconnecting,
    saveSuccess,
    save,
    reconnect,
    clear,
  };
}

function publishCachedState(next: FeishuBotCache): void {
  cachedState = next;
  for (const listener of cacheListeners) {
    listener(next);
  }
}
