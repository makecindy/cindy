import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';
import { usePersonalBotOwner } from './usePersonalBotOwner';
import { createLogger } from '@/lib/logger';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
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
let cachedState: FeishuBotCache | null = null;
subscribeDataOwnerGeneration(() => {
  cachedState = null;
});

export function useFeishuBot(): UseFeishuBotReturn {
  const { t } = useTranslation();
  const [service, setServiceState] = useState<FeishuBotService>(
    () => cachedState?.service ?? 'feishu',
  );
  const [appId, setAppIdState] = useState(() => cachedState?.appId ?? '');
  const [appSecret, setAppSecretState] = useState(() => cachedState?.appSecret ?? '');
  const editedRef = useRef({ appId: false, appSecret: false });
  const { isCurrent, refresh, loadInitial, finishInitial } = usePersonalBotOwner();
  const [status, setStatus] = useState<FeishuBotStatus>(() => cachedState?.status ?? 'idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(
    () => cachedState?.errorMessage ?? null,
  );
  const [hasSavedCreds, setHasSavedCredsState] = useState(
    () => cachedState?.hasSavedCreds ?? false,
  );
  const mayHaveSavedCredsRef = useRef(true);
  const unboundVersionRef = useRef(0);
  const setHasSavedCreds = useCallback((saved: boolean) => {
    mayHaveSavedCredsRef.current = saved;
    setHasSavedCredsState(saved);
  }, []);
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

  const reloadState = useCallback(async (): Promise<FeishuBotStatus | undefined> => {
    const owner = getDataOwnerGeneration();
    if (!isCurrent(owner)) return;
    const reloadRequestVersion = ++reloadRequestVersionRef.current;
    const statusPushVersion = statusPushVersionRef.current;
    const unboundVersion = unboundVersionRef.current;
    try {
      const state = await window.electronAPI.feishuBot.getState();
      if (!isCurrent(owner) || reloadRequestVersion !== reloadRequestVersionRef.current) return;
      const nextHasSavedCreds = state.hasSecret && unboundVersionRef.current === unboundVersion;
      const nextAppId = (nextHasSavedCreds && state.appId) || '';
      const nextAppSecret = (nextHasSavedCreds && state.appSecret) || '';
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
      setHasSavedCreds(nextHasSavedCreds);
      setOwnerOpenId(nextOwnerOpenId);
      setErrorMessage(nextErrorMessage);
      setLifecycleAnnouncementState(state.lifecycleAnnouncement);
      if (!editedRef.current.appId) setAppIdState(nextAppId);
      if (!editedRef.current.appSecret) setAppSecretState(nextAppSecret);
      cachedState = {
        service: nextService,
        appId: nextAppId,
        appSecret: nextAppSecret,
        status: nextStatus,
        errorMessage: nextErrorMessage,
        hasSavedCreds: nextHasSavedCreds,
        ownerOpenId: nextOwnerOpenId,
        lifecycleAnnouncement: state.lifecycleAnnouncement,
      };
      return nextStatus;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('getState failed:', msg);
    } finally {
      if (isCurrent(owner) && reloadRequestVersion === reloadRequestVersionRef.current) {
        finishInitial();
        setHasLoadedState(true);
      }
    }
  }, [isCurrent, setHasSavedCreds, finishInitial]);

  useEffect(() => {
    let active = true;
    const clearIfUnbound = async (owner: ReturnType<typeof getDataOwnerGeneration>) => {
      if (!active || !isCurrent(owner)) return;
      const statusPushVersion = statusPushVersionRef.current;
      try {
        const state = await window.electronAPI.feishuBot.getState();
        if (!active || !isCurrent(owner) || statusPushVersion !== statusPushVersionRef.current || state.hasSecret) return;
        unboundVersionRef.current += 1;
        setHasSavedCreds(false);
        setOwnerOpenId(null);
        if (!editedRef.current.appId) setAppIdState('');
        if (!editedRef.current.appSecret) setAppSecretState('');
        if (cachedState) {
          cachedState = {
            ...cachedState,
            appId: '',
            appSecret: '',
            hasSavedCreds: false,
            ownerOpenId: null,
          };
        }
      } catch (err) {
        log.error('getState failed:', err instanceof Error ? err.message : String(err));
      }
    };
    const unsub = window.electronAPI.feishuBot.onStatusChange((update) => {
      if (!active || !isCurrent()) return;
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
      if (update.status === 'idle' && mayHaveSavedCredsRef.current) void refresh(clearIfUnbound);
    });
    return () => {
      active = false;
      unsub();
    };
  }, [isCurrent, refresh, setHasSavedCreds]);

  useEffect(() => loadInitial(reloadState), [loadInitial, reloadState]);

  useEffect(() => {
    const unsub = window.electronAPI.feishuBot.onRegistrationStatus((payload) => {
      if (!isCurrent() || payload.status !== 'success') return;
      statusPushVersionRef.current += 1;
      editedRef.current = { appId: false, appSecret: false };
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
  }, [isCurrent, reloadState, setHasSavedCreds]);

  const setAppId = useCallback(
    (v: string) => {
      editedRef.current.appId = true;
      setAppIdState(v);
      setValidationError(null);
      if (saveSuccess) setSaveSuccess(false);
    },
    [saveSuccess],
  );

  const setAppSecret = useCallback((v: string) => {
    editedRef.current.appSecret = true;
    setAppSecretState(v);
  }, []);

  const save = useCallback(async () => {
    if (isSaving) return false;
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
    const owner = getDataOwnerGeneration();

    try {
      const { verdict } = await window.electronAPI.feishuBot.save({
        appId: trimmedAppId,
        appSecret: trimmedSecret,
        service,
      });

      if (!isCurrent(owner)) return false;
      if (verdict === 'connected' || verdict === 'pending') {
        statusPushVersionRef.current += 1;
        editedRef.current = { appId: false, appSecret: false };
      }
      if (verdict !== 'connected') {
        await reloadState();
      }

      if (verdict === 'connected') {
        setStatus('connected');
        setHasSavedCreds(true);
        setSaveSuccess(true);
        cachedState = {
          service,
          appId: trimmedAppId,
          appSecret: trimmedSecret,
          status: 'connected',
          errorMessage: null,
          hasSavedCreds: true,
          ownerOpenId: cachedState?.ownerOpenId ?? null,
          lifecycleAnnouncement: cachedState?.lifecycleAnnouncement ?? true,
        };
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
      const msg = err instanceof Error ? err.message : String(err);
      setStatus('error');
      toast.error(t('logic.toasts.feishuBotSaveFailed', { message: msg }));
      return false;
    } finally {
      setIsSaving(false);
    }
  }, [appId, appSecret, isCurrent, isSaving, reloadState, service, setHasSavedCreds, t]);

  const clear = useCallback(async () => {
    if (isClearing) return;
    setIsClearing(true);
    const owner = getDataOwnerGeneration();
    try {
      await window.electronAPI.feishuBot.clear();
      if (!isCurrent(owner)) return;
      editedRef.current = { appId: false, appSecret: false };
      unboundVersionRef.current += 1;
      setHasSavedCreds(false);
      setOwnerOpenId(null);
      setAppIdState('');
      setAppSecretState('');
      setStatus('idle');
      setErrorMessage(null);
      cachedState = {
        service,
        appId: '',
        appSecret: '',
        status: 'idle',
        errorMessage: null,
        hasSavedCreds: false,
        ownerOpenId: null,
        lifecycleAnnouncement: cachedState?.lifecycleAnnouncement ?? true,
      };
      setFeishuNotificationsEnabled(false);
      toast.success(t('logic.toasts.feishuBotCleared'));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(t('logic.toasts.feishuBotClearFailed', { message: msg }));
    } finally {
      setIsClearing(false);
    }
  }, [isClearing, isCurrent, service, setHasSavedCreds, t]);

  const reconnect = useCallback(async () => {
    if (isReconnecting || isClearing) return false;
    setIsReconnecting(true);
    const pushVersion = statusPushVersionRef.current;
    const owner = getDataOwnerGeneration();
    try {
      const { verdict } = await window.electronAPI.feishuBot.reconnect();
      if (!isCurrent(owner)) return false;
      const refreshedStatus = await reloadState();
      if (!isCurrent(owner)) return false;
      const liveStatus =
        refreshedStatus ??
        (statusPushVersionRef.current !== pushVersion
          ? (latestStatusPushRef.current?.status ?? verdict)
          : verdict);
      if (!refreshedStatus && statusPushVersionRef.current === pushVersion) {
        setStatus(liveStatus);
        setErrorMessage(null);
        if (cachedState) cachedState = { ...cachedState, status: liveStatus, errorMessage: null };
      }
      if (liveStatus === 'connected') {
        toast.success(t('logic.toasts.feishuBotReconnected'));
        return true;
      }
      return false;
    } catch (err) {
      if (!isCurrent(owner)) return false;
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
  }, [isClearing, isCurrent, isReconnecting, reloadState, t]);

  const setLifecycleAnnouncement = useCallback((enabled: boolean) => {
    const version = ++lifecycleWriteVersionRef.current;
    const owner = getDataOwnerGeneration();
    void window.electronAPI.feishuBot.setLifecycleAnnouncement(enabled).then((result) => {
      if (!isCurrent(owner) || version !== lifecycleWriteVersionRef.current) return;
      if (!result.ok) {
        toast.error(t('ipcError.INTERNAL'));
        return;
      }
      setLifecycleAnnouncementState(enabled);
      if (cachedState) cachedState = { ...cachedState, lifecycleAnnouncement: enabled };
    }).catch((err) => {
      if (version !== lifecycleWriteVersionRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      log.error('setLifecycleAnnouncement failed:', msg);
      toast.error(t(mapIpcErrorToI18nKey(err, { fallback: 'ipcError.INTERNAL' })));
    });
  }, [isCurrent, t]);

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
