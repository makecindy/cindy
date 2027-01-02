import { remoteRunInterruptionKey } from '@cindy/maker-shared/synthetic-trigger';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { sharedTaskRecoveryFor, sharedTaskRecoveryStage } from '../../shared/sharedTaskRecovery';
import { remoteAppNotRunningI18nKey } from '../../shared/remoteAppNotRunning';
import { extractUsageLimitRecoveryHint } from '../../shared/usageLimitRecovery';
import { makerChatStore } from '@/lib/makerChatStore';

export function useSharedTaskRecovery(input: { sessionId?: string; agentDeviceId?: string | null; agentKind?: string; error: string; errorReason?: string | null; active: boolean; handledUsageLimit?: boolean }) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const [manual, setManual] = useState<{ episode?: string; nonce: number }>({ nonce: 0 });
  const [picker, setPicker] = useState<{ sessionId?: string; nonce: number }>({ nonce: 0 });
  const [consumed, setConsumed] = useState<{ sessionId?: string; nonce: number }>({ nonce: 0 });
  const pickerNonceRef = useRef(0);
  const accountLimit = input.agentKind === 'codex'
    && extractUsageLimitRecoveryHint({ message: input.error })?.isAccountUsageLimit;
  const reason = input.handledUsageLimit || accountLimit ? undefined : sharedTaskRecoveryFor(input.error, input.agentDeviceId);
  const remoteRunKey = remoteRunInterruptionKey(input.errorReason, input.error);
  const reasonKey = remoteRunKey ? `chat.errorBanner.${remoteRunKey}`
    : remoteAppNotRunningI18nKey(input.error) ?? `sharedTaskRecovery.reason.${reason}`;
  const stage = sharedTaskRecoveryStage(input.error) ?? 'unknown';
  const episode = JSON.stringify([input.sessionId, input.agentDeviceId, input.error]);
  const request = manual.episode === episode ? manual.nonce : 0;
  const key = JSON.stringify([episode, request]);
  const shown = useRef<string | undefined>(undefined);
  useEffect(() => {
    const sessionId = input.sessionId;
    if (!input.error) shown.current = undefined;
    if (!input.active || !sessionId || !reason || shown.current === key
      || (request === 0 && makerChatStore.getSnapshot(sessionId).sharedTaskRecoveryAcknowledged === episode)) return;
    const abort = new AbortController();
    void Promise.resolve().then(async () => {
      if (abort.signal.aborted) return;
      const accepted = await confirm({
        title: t('sharedTaskRecovery.title'),
        description: `${t(`sharedTaskRecovery.stage.${stage}`)}\n\n${t(reasonKey)}\n\n${t('sharedTaskRecovery.description')}`,
        textClassName: 'whitespace-pre-line',
        confirmText: t('sharedTaskRecovery.choose'),
        cancelText: t('sharedTaskRecovery.cancel'),
      }, abort.signal);
      if (abort.signal.aborted) return;
      shown.current = key;
      makerChatStore.acknowledgeSharedTaskRecovery(sessionId, episode);
      setManual(value => value.episode === episode && value.nonce === request
        ? { nonce: value.nonce } : value);
      if (accepted) {
        const nonce = ++pickerNonceRef.current;
        setPicker({ sessionId, nonce });
      }
    });
    return () => abort.abort();
  }, [input.active, input.sessionId, key, episode, request, reason, reasonKey, stage, confirm, t]);
  const askAgain = useCallback(() => setManual(value => ({ episode, nonce: value.nonce + 1 })), [episode]);
  const openModelPicker = useCallback(() => {
    const nonce = ++pickerNonceRef.current;
    setPicker({ sessionId: input.sessionId, nonce });
    return nonce;
  }, [input.sessionId]);
  const consumeModelPickerRequest = useCallback((nonce: number) => {
    setConsumed({ sessionId: input.sessionId, nonce });
  }, [input.sessionId]);
  return { modelPickerRequest: picker.sessionId === input.sessionId
      && !(consumed.sessionId === input.sessionId && consumed.nonce === picker.nonce) ? picker.nonce : 0,
    openModelPicker,
    consumeModelPickerRequest,
    askAgain: reason && input.active ? askAgain : undefined };
}
