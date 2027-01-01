import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const log = createLogger('useTelegramBot');
export const OWNER_USER_ID_PATTERN = /^\d{4,20}$/;
export const BOT_TOKEN_PATTERN = /^\d+:[A-Za-z0-9_-]{20,}$/;

interface TelegramBotCache {
  ownerUserId: string;
  botUsername: string | null;
  status: TelegramBotTransportStatus;
}

let cachedState: TelegramBotCache | null = null;
subscribeDataOwnerGeneration(() => {
  cachedState = null;
});

export function describeTelegramStatusFailure(
  status: TelegramBotTransportStatus,
  t: (key: string) => string,
): string {
  if (status.kind !== 'error') return t(`settings.telegramBot.status.${status.kind}`);
  if (status.code) return t(`settings.telegramBot.errorCode.${status.code}`);
  return status.reason;
}

export interface UseTelegramBotReturn {
  token: string;
  setToken: (v: string) => void;
  ownerUserId: string;
  setOwnerUserId: (v: string) => void;
  status: TelegramBotTransportStatus;
  botUsername: string | null;
  validationError: string | null;
  saveTimedOut: boolean;
  isSaving: boolean;
  isDisconnecting: boolean;
  isTogglingOnline: boolean;
  canConnect: boolean;
  connect: () => Promise<boolean>;
  disconnect: () => Promise<void>;
  setOnline: (online: boolean) => Promise<void>;
}

export function useTelegramBot(): UseTelegramBotReturn {
  const { t } = useTranslation();
  const [token, setTokenState] = useState('');
  const [ownerUserId, setOwnerUserIdState] = useState(() => cachedState?.ownerUserId ?? '');
  const [botUsername, setBotUsername] = useState<string | null>(
    () => cachedState?.botUsername ?? null,
  );
  const [status, setStatus] = useState<TelegramBotTransportStatus>(
    () => cachedState?.status ?? { kind: 'idle' },
  );
  const [validationError, setValidationError] = useState<string | null>(null);
  const [saveTimedOut, setSaveTimedOut] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isDisconnecting, setIsDisconnecting] = useState(false);
  const [isTogglingOnline, setIsTogglingOnline] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const state = await window.electronAPI.telegramBot.getStatus();
        if (cancelled) return;
        const nextOwnerUserId = state.ownerUserId ?? '';
        setStatus(state.status);
        setOwnerUserIdState(nextOwnerUserId);
        setBotUsername(state.botUsername);
        cachedState = {
          ownerUserId: nextOwnerUserId,
          botUsername: state.botUsername,
          status: state.status,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error('getStatus failed:', msg);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const unsub = window.electronAPI.telegramBot.onStatusChange((update) => {
      setStatus(update.status);
      if (update.status.kind === 'connected') setSaveTimedOut(false);
      setBotUsername(update.botUsername);
      cachedState = {
        ownerUserId: cachedState?.ownerUserId ?? '',
        botUsername: update.botUsername,
        status: update.status,
      };
    });
    return unsub;
  }, []);

  const setToken = useCallback((v: string) => {
    setTokenState(v);
    setValidationError(null);
    setSaveTimedOut(false);
  }, []);

  const setOwnerUserId = useCallback((v: string) => {
    setOwnerUserIdState(v);
    setValidationError(null);
    setSaveTimedOut(false);
  }, []);

  const connect = useCallback(async () => {
    if (isSaving) return false;
    const trimmedToken = token.trim();
    const trimmedOwnerUserId = ownerUserId.trim();

    if (!trimmedToken || !trimmedOwnerUserId) {
      setValidationError(t('logic.validation.telegramFieldsRequired'));
      return false;
    }
    if (!BOT_TOKEN_PATTERN.test(trimmedToken)) {
      setValidationError(t('logic.validation.telegramTokenFormat'));
      return false;
    }
    if (!OWNER_USER_ID_PATTERN.test(trimmedOwnerUserId)) {
      setValidationError(t('logic.validation.telegramOwnerUserIdFormat'));
      return false;
    }

    setValidationError(null);
    setSaveTimedOut(false);
    setIsSaving(true);
    try {
      const result = await window.electronAPI.telegramBot.setConfig({
        token: trimmedToken,
        ownerUserId: trimmedOwnerUserId,
      });
      const canonicalOwnerUserId = result.ownerUserId ?? '';
      setStatus(result.status);
      if (!result.saveTimedOut) setOwnerUserIdState(canonicalOwnerUserId);
      setBotUsername(result.botUsername);
      cachedState = {
        ownerUserId: canonicalOwnerUserId,
        botUsername: result.botUsername,
        status: result.status,
      };
      if (result.saveTimedOut) {
        setSaveTimedOut(true);
        toast.error(t('settings.telegramBot.connectTimedOut'));
        return false;
      }
      if (result.saveErrorStatus?.kind === 'error' || result.status.kind === 'error') {
        toast.error(t('logic.toasts.telegramBotConnectFailed'));
        return false;
      }
      toast.success(t('logic.toasts.telegramBotConnected'));
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('setConfig failed:', msg);
      toast.error(t('logic.toasts.telegramBotSaveFailed', { message: msg }));
      return false;
    } finally {
      setIsSaving(false);
    }
  }, [isSaving, ownerUserId, t, token]);

  const disconnect = useCallback(async () => {
    if (isDisconnecting) return;
    setIsDisconnecting(true);
    try {
      const result = await window.electronAPI.telegramBot.disconnect();
      setStatus(result.status);
      if (result.status.kind === 'error') {
        if (cachedState) cachedState = { ...cachedState, status: result.status };
        toast.error(t('logic.toasts.telegramBotDisconnectFailed', {
          message: describeTelegramStatusFailure(result.status, t),
        }));
        return;
      }
      setOwnerUserIdState('');
      setTokenState('');
      setBotUsername(null);
      setValidationError(null);
      setSaveTimedOut(false);
      cachedState = {
        ownerUserId: '',
        botUsername: null,
        status: result.status,
      };
      toast.success(t('logic.toasts.telegramBotDisconnected'));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('disconnect failed:', msg);
      toast.error(t('logic.toasts.telegramBotDisconnectFailed', { message: msg }));
    } finally {
      setIsDisconnecting(false);
    }
  }, [isDisconnecting, t]);

  const setOnline = useCallback(
    async (online: boolean) => {
      if (isTogglingOnline) return;
      setIsTogglingOnline(true);
      try {
        const result = await window.electronAPI.telegramBot.setOnline({ online });
        setStatus(result.status);
        cachedState = {
          ownerUserId: cachedState?.ownerUserId ?? '',
          botUsername: cachedState?.botUsername ?? null,
          status: result.status,
        };
        const reached = online ? result.status.kind === 'connected' : result.status.kind === 'offline';
        if (!reached) {
          toast.error(
            t('logic.toasts.telegramBotToggleOnlineFailed', {
              message: describeTelegramStatusFailure(result.status, t),
            }),
          );
          return;
        }
        toast.success(
          online
            ? t('logic.toasts.telegramBotWentOnline')
            : t('logic.toasts.telegramBotWentOffline'),
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error('setOnline failed:', msg);
        toast.error(t('logic.toasts.telegramBotToggleOnlineFailed', { message: msg }));
      } finally {
        setIsTogglingOnline(false);
      }
    },
    [isTogglingOnline, t],
  );

  const canConnect =
    BOT_TOKEN_PATTERN.test(token.trim()) &&
    OWNER_USER_ID_PATTERN.test(ownerUserId.trim()) &&
    !isSaving &&
    !isDisconnecting &&
    !isTogglingOnline;

  return {
    token,
    setToken,
    ownerUserId,
    setOwnerUserId,
    status,
    botUsername,
    validationError,
    saveTimedOut,
    isSaving,
    isDisconnecting,
    isTogglingOnline,
    canConnect,
    connect,
    disconnect,
    setOnline,
  };
}
