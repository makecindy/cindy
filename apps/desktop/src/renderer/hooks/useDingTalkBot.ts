import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { usePersonalBotOwner } from './usePersonalBotOwner';
import { createLogger } from '@/lib/logger';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';

const log = createLogger('useDingTalkBot');

interface CachedState {
  appKey: string;
  hasSecret: boolean;
  ownerUserId: string;
  status: DingTalkBotTransportStatus;
}

let cachedState: CachedState | null = null;
subscribeDataOwnerGeneration(() => {
  cachedState = null;
});

function connectFailureToastKey(error: unknown): string {
  switch (extractIpcError(error)?.code) {
    case 'DINGTALK_AUTH_FAILED':
      return 'logic.toasts.dingtalkBotAuthFailed';
    case 'DINGTALK_NETWORK_FAILED':
      return 'logic.toasts.dingtalkBotNetworkFailed';
    case 'DINGTALK_STREAM_CONNECTION_FAILED':
      return 'logic.toasts.dingtalkBotStreamFailed';
    default:
      return 'logic.toasts.dingtalkBotConnectFailed';
  }
}

export function useDingTalkBot() {
  const { t } = useTranslation();
  const [appKey, setAppKeyState] = useState(() => cachedState?.appKey ?? '');
  const [appSecret, setAppSecretState] = useState('');
  const [hasSecret, setHasSecret] = useState(() => cachedState?.hasSecret ?? false);
  const [ownerUserId, setOwnerUserId] = useState(() => cachedState?.ownerUserId ?? '');
  const [status, setStatus] = useState<DingTalkBotTransportStatus>(
    () => cachedState?.status ?? { kind: 'idle' },
  );
  const [validationError, setValidationError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isClearing, setIsClearing] = useState(false);
  const { isCurrent, refresh, loadInitial, finishInitial } = usePersonalBotOwner();
  const appKeyEditedRef = useRef(false);
  const mayHaveSecretRef = useRef(true);
  const savedStateVersionRef = useRef(0);

  const updateState = useCallback(
    (state: {
      appKey: string | null;
      hasSecret: boolean;
      ownerUserId: string | null;
      status: DingTalkBotTransportStatus;
    }, preserveDraft = false) => {
      if (!isCurrent()) return;
      finishInitial();
      const next = {
        appKey: state.appKey ?? '',
        hasSecret: state.hasSecret,
        ownerUserId: state.ownerUserId ?? '',
        status: state.status,
      };
      savedStateVersionRef.current += 1;
      if (!preserveDraft) appKeyEditedRef.current = false;
      mayHaveSecretRef.current = next.hasSecret;
      if (!appKeyEditedRef.current) setAppKeyState(next.appKey);
      setHasSecret(next.hasSecret);
      setOwnerUserId(next.ownerUserId);
      setStatus(next.status);
      cachedState = next;
    },
    [isCurrent, finishInitial],
  );

  useEffect(() => {
    let lastPush: DingTalkBotTransportStatus | undefined;
    let pendingIdleRead: number | undefined;
    const readState = async (version: number, owner = getDataOwnerGeneration()) => {
      if (!isCurrent(owner) || version !== savedStateVersionRef.current) return;
      try {
        const state = await window.electronAPI.dingtalkBot.getState();
        if (!isCurrent(owner) || version !== savedStateVersionRef.current) return;
        updateState({ ...state, status: lastPush ?? state.status }, true);
      } catch (error) {
        if (isCurrent(owner) && version === savedStateVersionRef.current) finishInitial();
        log.error('getState failed:', error instanceof Error ? error.message : String(error));
      }
    };
    const refreshRead = (version: number) => {
      pendingIdleRead = version;
      void refresh(async (owner) => {
        try {
          await readState(version, owner);
        } finally {
          if (pendingIdleRead === version) pendingIdleRead = undefined;
        }
      });
    };
    const unsubStatus = window.electronAPI.dingtalkBot.onStatusChange(({ status: next }) => {
      if (!isCurrent()) return;
      setStatus(next);
      if (cachedState) cachedState = { ...cachedState, status: next };
      const wasIdle = lastPush?.kind === 'idle';
      lastPush = next;
      if (next.kind !== 'idle') {
        if (wasIdle) {
          const version = ++savedStateVersionRef.current;
          if (pendingIdleRead !== undefined) refreshRead(version);
        }
        return;
      }
      if (wasIdle && !mayHaveSecretRef.current) return;
      refreshRead(++savedStateVersionRef.current);
    });
    const unsubOwner = window.electronAPI.dingtalkBot.onOwnerChange(({ ownerUserId: next }) => {
      if (!isCurrent()) return;
      setOwnerUserId(next);
      if (cachedState) cachedState = { ...cachedState, ownerUserId: next };
    });
    const stopInitial = loadInitial(() => readState(savedStateVersionRef.current));
    return () => {
      stopInitial();
      savedStateVersionRef.current += 1;
      unsubStatus();
      unsubOwner();
    };
  }, [isCurrent, refresh, updateState, loadInitial, finishInitial]);

  const setAppKey = useCallback((value: string) => {
    appKeyEditedRef.current = true;
    setAppKeyState(value);
    setValidationError(null);
  }, []);

  const setAppSecret = useCallback((value: string) => {
    setAppSecretState(value);
    setValidationError(null);
  }, []);

  const connect = useCallback(async () => {
    if (isSaving) return false;
    const key = appKey.trim();
    const secret = appSecret.trim();
    if (!key || !secret) {
      setValidationError(t('logic.validation.dingtalkFieldsRequired'));
      return false;
    }
    setIsSaving(true);
    setValidationError(null);
    const owner = getDataOwnerGeneration();
    try {
      const state = await window.electronAPI.dingtalkBot.save({
        appKey: key,
        appSecret: secret,
      });
      if (!isCurrent(owner)) return false;
      updateState(state);
      setAppSecretState('');
      toast.success(t('logic.toasts.dingtalkBotConnected'));
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.error('save failed:', message);
      toast.error(t(connectFailureToastKey(error)));
      return false;
    } finally {
      setIsSaving(false);
    }
  }, [appKey, appSecret, isCurrent, isSaving, t, updateState]);

  const reconnect = useCallback(async () => {
    if (isSaving) return false;
    setIsSaving(true);
    const owner = getDataOwnerGeneration();
    try {
      const state = await window.electronAPI.dingtalkBot.reconnect();
      if (!isCurrent(owner)) return false;
      updateState(state);
      toast.success(t('logic.toasts.dingtalkBotConnected'));
      return true;
    } catch (error) {
      log.error('reconnect failed:', error instanceof Error ? error.message : String(error));
      try {
        if (!isCurrent(owner)) return false;
        const state = await window.electronAPI.dingtalkBot.getState();
        if (isCurrent(owner)) updateState(state, true);
      } catch {
      }
      toast.error(t(connectFailureToastKey(error)));
      return false;
    } finally {
      setIsSaving(false);
    }
  }, [isCurrent, isSaving, t, updateState]);

  const clear = useCallback(async () => {
    if (isClearing) return;
    setIsClearing(true);
    const owner = getDataOwnerGeneration();
    try {
      await window.electronAPI.dingtalkBot.clear();
      if (!isCurrent(owner)) return;
      updateState({
        appKey: null,
        hasSecret: false,
        ownerUserId: null,
        status: { kind: 'idle' },
      });
      setAppSecretState('');
      toast.success(t('logic.toasts.dingtalkBotDisconnected'));
    } catch (error) {
      log.error('clear failed:', error instanceof Error ? error.message : String(error));
      toast.error(t('logic.toasts.dingtalkBotDisconnectFailed'));
    } finally {
      setIsClearing(false);
    }
  }, [isClearing, isCurrent, t, updateState]);

  return {
    appKey,
    appSecret,
    hasSecret,
    ownerUserId,
    status,
    validationError,
    isSaving,
    isClearing,
    canConnect: Boolean(appKey.trim() && appSecret.trim() && !isSaving && !isClearing),
    setAppKey,
    setAppSecret,
    connect,
    reconnect,
    clear,
  };
}
