import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { createLogger } from '@/lib/logger';
import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';

const log = createLogger('useWecomBot');

interface CachedState {
  status: WecomBotTransportStatus;
  botId: string;
  ownerUserId: string;
  lifecycleAnnouncement: boolean;
}

let cachedState: CachedState | null = null;
subscribeDataOwnerGeneration(() => {
  cachedState = null;
});

export function useWecomBot() {
  const { t } = useTranslation();
  const [savedBotId, setSavedBotId] = useState(() => cachedState?.botId ?? '');
  const [draftBotId, setDraftBotId] = useState<string | null>(null);
  const botId = draftBotId ?? savedBotId;
  const [secret, setSecret] = useState('');
  const [ownerUserId, setOwnerUserId] = useState(() => cachedState?.ownerUserId ?? '');
  const [status, setStatus] = useState<WecomBotTransportStatus>(
    () => cachedState?.status ?? { kind: 'idle' },
  );
  const [lifecycleAnnouncement, setLifecycleAnnouncementState] = useState(
    () => cachedState?.lifecycleAnnouncement ?? true,
  );
  const [isSaving, setIsSaving] = useState(false);
  const [isReconnecting, setIsReconnecting] = useState(false);
  const [isDisconnecting, setIsDisconnecting] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void window.electronAPI.wecomBot
      .getStatus()
      .then((state) => {
        if (cancelled) return;
        const next: CachedState = {
          status: state.status,
          botId: state.botId ?? '',
          ownerUserId: state.ownerUserId ?? '',
          lifecycleAnnouncement: state.lifecycleAnnouncement ?? cachedState?.lifecycleAnnouncement ?? true,
        };
        cachedState = next;
        setStatus(next.status);
        setSavedBotId(next.botId);
        setOwnerUserId(next.ownerUserId);
        setLifecycleAnnouncementState(next.lifecycleAnnouncement);
      })
      .catch((error) => {
        log.error('getStatus failed:', error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(
    () =>
      window.electronAPI.wecomBot.onStatusChange((state) => {
        const next: CachedState = {
          status: state.status,
          botId: state.botId ?? '',
          ownerUserId: state.ownerUserId ?? '',
          lifecycleAnnouncement: state.lifecycleAnnouncement ?? cachedState?.lifecycleAnnouncement ?? true,
        };
        cachedState = next;
        setStatus(next.status);
        setSavedBotId(next.botId);
        setOwnerUserId(next.ownerUserId);
        setLifecycleAnnouncementState(next.lifecycleAnnouncement);
        if (next.status.kind === 'connected') setSecret('');
      }),
    [],
  );

  const connect = useCallback(async () => {
    if (isSaving) return false;
    const nextBotId = botId.trim();
    const nextSecret = secret.trim();
    if (!nextBotId || !nextSecret) {
      setValidationError(t('settings.wecomBot.fieldsRequired'));
      return false;
    }
    setValidationError(null);
    setIsSaving(true);
    try {
      const result = await window.electronAPI.wecomBot.setConfig({
        botId: nextBotId,
        secret: nextSecret,
      });
      const next: CachedState = {
        status: result.status,
        botId: result.botId ?? '',
        ownerUserId: result.ownerUserId ?? '',
        lifecycleAnnouncement: result.lifecycleAnnouncement ?? cachedState?.lifecycleAnnouncement ?? true,
      };
      cachedState = next;
      setStatus(next.status);
      setSavedBotId(next.botId);
      setOwnerUserId(next.ownerUserId);
      setLifecycleAnnouncementState(next.lifecycleAnnouncement);
      if (!result.saveErrorStatus && next.botId) setDraftBotId(null);
      if (next.status.kind === 'connected') setSecret('');
      if (result.saveErrorStatus?.kind === 'error' || result.status.kind === 'error') {
        toast.error(t('settings.wecomBot.connectFailed'));
        return false;
      }
      toast.success(t('settings.wecomBot.configSaved'));
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.error('setConfig failed:', message);
      toast.error(t('settings.wecomBot.saveFailed', { message }));
      return false;
    } finally {
      setIsSaving(false);
    }
  }, [botId, isSaving, secret, t]);

  const reconnect = useCallback(async () => {
    if (isSaving || isReconnecting || !savedBotId) return false;
    setValidationError(null);
    setIsReconnecting(true);
    try {
      const result = await window.electronAPI.wecomBot.reconnect();
      const next: CachedState = {
        status: result.status,
        botId: result.botId ?? '',
        ownerUserId: result.ownerUserId ?? '',
        lifecycleAnnouncement: result.lifecycleAnnouncement ?? cachedState?.lifecycleAnnouncement ?? true,
      };
      cachedState = next;
      setStatus(next.status);
      setSavedBotId(next.botId);
      setOwnerUserId(next.ownerUserId);
      setLifecycleAnnouncementState(next.lifecycleAnnouncement);
      if (result.status.kind === 'error') {
        toast.error(t('settings.wecomBot.connectFailed'));
        return false;
      }
      toast.success(t('settings.wecomBot.reconnecting'));
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.error('reconnect failed:', message);
      toast.error(t('settings.wecomBot.reconnectFailed', { message }));
      return false;
    } finally {
      setIsReconnecting(false);
    }
  }, [savedBotId, isReconnecting, isSaving, t]);

  const disconnect = useCallback(async () => {
    if (isDisconnecting) return;
    setIsDisconnecting(true);
    try {
      const result = await window.electronAPI.wecomBot.disconnect();
      const next: CachedState = {
        status: result.status,
        botId: '',
        ownerUserId: '',
        lifecycleAnnouncement: result.lifecycleAnnouncement ?? cachedState?.lifecycleAnnouncement ?? true,
      };
      cachedState = next;
      setStatus(next.status);
      setSavedBotId('');
      setDraftBotId(null);
      setSecret('');
      setOwnerUserId('');
      setLifecycleAnnouncementState(next.lifecycleAnnouncement);
      setValidationError(null);
      toast.success(t('settings.wecomBot.disconnected'));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.error('disconnect failed:', message);
      toast.error(t('settings.wecomBot.disconnectFailed', { message }));
    } finally {
      setIsDisconnecting(false);
    }
  }, [isDisconnecting, t]);

  const setLifecycleAnnouncement = useCallback((enabled: boolean) => {
    const previous = cachedState?.lifecycleAnnouncement ?? lifecycleAnnouncement;
    setLifecycleAnnouncementState(enabled);
    if (cachedState) cachedState = { ...cachedState, lifecycleAnnouncement: enabled };
    const setter = window.electronAPI.wecomBot.setLifecycleAnnouncement;
    if (!setter) return;
    void setter(enabled).catch((error) => {
      log.error('setLifecycleAnnouncement failed:', error instanceof Error ? error.message : String(error));
      setLifecycleAnnouncementState(previous);
      if (cachedState) cachedState = { ...cachedState, lifecycleAnnouncement: previous };
    });
  }, [lifecycleAnnouncement]);

  const hasSavedCreds = Boolean(savedBotId);

  return {
    botId,
    savedBotId,
    setBotId: (value: string) => {
      setDraftBotId(value);
      setValidationError(null);
    },
    secret,
    setSecret: (value: string) => {
      setSecret(value);
      setValidationError(null);
    },
    ownerUserId,
    status,
    lifecycleAnnouncement,
    setLifecycleAnnouncement,
    hasSavedCreds,
    validationError,
    isSaving,
    isReconnecting,
    isDisconnecting,
    canConnect: Boolean(
      botId.trim() &&
        secret.trim() &&
        status.kind !== 'connecting' &&
        !isSaving &&
        !isReconnecting &&
        !isDisconnecting,
    ),
    canReconnect: Boolean(
      savedBotId &&
        !secret.trim() &&
        status.kind !== 'connecting' &&
        !isSaving &&
        !isReconnecting &&
        !isDisconnecting,
    ),
    connect,
    reconnect,
    disconnect,
  };
}
