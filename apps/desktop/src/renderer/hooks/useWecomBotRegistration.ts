import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as QRCode from 'qrcode';

import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import { extractIpcError } from '@/utils/ipcError';
import { toQrColors } from './useFeishuBotRegistration';

const log = createLogger('useWecomBotRegistration');

function getCssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function getQrColors(): { dark: string; light: string } {
  if (document.documentElement.classList.contains('dark')) {
    return toQrColors(
      getCssVar('--settings-btn-primary-text'),
      getCssVar('--settings-btn-primary-bg'),
    );
  }
  return toQrColors(
    getCssVar('--settings-section-title'),
    getCssVar('--settings-btn-primary-text'),
  );
}

export type WecomBotRegistrationPhase =
  | 'idle'
  | 'starting'
  | 'qr'
  | 'scanned'
  | 'success'
  | 'expired'
  | 'cancelled'
  | 'error';

/** 设置页与伙伴页共用同一套企业微信扫码 UI; 由调用方注入各自的 IPC 与轮次通道。 */
export interface WecomBotRegistrationTransport {
  begin: () => Promise<WecomBotRegistrationBeginResult>;
  cancel: (runId?: number) => Promise<unknown>;
  onStatus: (callback: (payload: WecomBotRegistrationStatusPayload) => void) => () => void;
}

export interface UseWecomBotRegistrationReturn {
  phase: WecomBotRegistrationPhase;
  verificationUrl: string | null;
  qrPageUrl: string | null;
  expiresAt: number | null;
  qrDataUrl: string | null;
  errorMessage: string | null;
  secondsLeft: number | null;
  beginRegistration: () => Promise<void>;
  cancelRegistration: () => Promise<void>;
}

export function useWecomBotRegistration(
  transport?: WecomBotRegistrationTransport,
): UseWecomBotRegistrationReturn {
  const { t } = useTranslation();
  const resolvedTransport = useMemo<WecomBotRegistrationTransport>(
    () =>
      transport ?? {
        begin: () => {
          const fn = window.electronAPI.wecomBot.registrationBegin;
          return fn
            ? fn()
            : Promise.resolve({ ok: false, error: 'WeCom QR registration unavailable' });
        },
        cancel: (runId) => window.electronAPI.wecomBot.registrationCancel?.(runId) ?? Promise.resolve(),
        onStatus: (callback) => window.electronAPI.wecomBot.onRegistrationStatus?.(callback) ?? (() => {}),
      },
    [transport],
  );
  const [phase, setPhase] = useState<WecomBotRegistrationPhase>('idle');
  const [verificationUrl, setVerificationUrl] = useState<string | null>(null);
  const [qrPageUrl, setQrPageUrl] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const generationRef = useRef(0);
  const activeRunRef = useRef<number | null>(null);
  const beginInFlightRef = useRef<number | null>(null);
  const mainRunIdRef = useRef<number | null>(null);

  const clearLocalRegistration = useCallback(() => {
    generationRef.current += 1;
    mainRunIdRef.current = null;
    activeRunRef.current = null;
  }, []);

  const invalidateRegistration = useCallback(() => {
    generationRef.current += 1;
    if (activeRunRef.current === null) {
      mainRunIdRef.current = null;
      return;
    }
    activeRunRef.current = null;
    const runId = mainRunIdRef.current;
    mainRunIdRef.current = null;
    if (runId === null) return;
    void resolvedTransport.cancel(runId).catch((err: unknown) => {
      log.warn('registration cancel failed:', err);
    });
  }, [resolvedTransport]);

  useEffect(() => {
    setPhase('idle');
    setVerificationUrl(null);
    setQrPageUrl(null);
    setExpiresAt(null);
    setQrDataUrl(null);
    setErrorMessage(null);
    return invalidateRegistration;
  }, [invalidateRegistration]);

  const waitingForScan = phase === 'qr' || phase === 'scanned';

  useEffect(() => {
    if (!expiresAt || !waitingForScan) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [expiresAt, waitingForScan]);

  const secondsLeft = useMemo(() => {
    if (!expiresAt || !waitingForScan) return null;
    return Math.max(0, Math.ceil((expiresAt - now) / 1000));
  }, [expiresAt, now, waitingForScan]);

  useEffect(() => {
    if (waitingForScan && secondsLeft === 0) {
      // 倒计时只收起二维码，不主动取消在途轮询，避免最后一秒确认的凭证被丢弃。
      setPhase('expired');
    }
  }, [waitingForScan, secondsLeft]);

  useEffect(() => {
    const off = resolvedTransport.onStatus((payload) => {
      if (payload.status === 'pending') return;
      if (payload.runId === undefined || payload.runId !== mainRunIdRef.current) return;
      if (activeRunRef.current === null) return;

      if (payload.status === 'scanned') {
        setPhase('scanned');
        setErrorMessage(null);
        return;
      }

      activeRunRef.current = null;
      generationRef.current += 1;

      if (payload.status === 'cancelled') {
        setPhase('cancelled');
        setErrorMessage(null);
        return;
      }

      if (payload.status === 'success') {
        setPhase('success');
        setErrorMessage(null);
        toast.success(t('settings.wecomBot.configSaved'));
        return;
      }

      if (payload.status === 'expired') {
        setPhase('expired');
        setErrorMessage(payload.error ?? t('logic.errors.qrExpired'));
        return;
      }

      setPhase('error');
      setErrorMessage(
        payload.error === 'CREDENTIAL_SAVE_FAILED'
          ? t('logic.errors.credentialSaveFailed')
          : (payload.error ?? t('logic.errors.registrationFailed')),
      );
    });
    return off;
  }, [t, resolvedTransport]);

  const beginRegistration = useCallback(async () => {
    if (beginInFlightRef.current === generationRef.current) return;
    let token = generationRef.current;
    beginInFlightRef.current = token;
    try {
      if (activeRunRef.current !== null) {
        const retryGeneration = ++generationRef.current;
        token = retryGeneration;
        beginInFlightRef.current = retryGeneration;
        const previousRunId = mainRunIdRef.current;
        activeRunRef.current = null;
        mainRunIdRef.current = null;
        setPhase('starting');
        setErrorMessage(null);
        setQrDataUrl(null);
        if (previousRunId !== null) {
          try {
            await resolvedTransport.cancel(previousRunId);
          } catch (err) {
            log.warn('registration cancel failed:', err);
          }
        }
        if (generationRef.current !== retryGeneration) return;
      }
      const runId = ++generationRef.current;
      token = runId;
      beginInFlightRef.current = runId;
      activeRunRef.current = runId;
      mainRunIdRef.current = null;
      setPhase('starting');
      setErrorMessage(null);
      setQrDataUrl(null);

      try {
        const result = await resolvedTransport.begin();
        if (generationRef.current !== runId) {
          if (result.runId !== undefined) {
            void resolvedTransport.cancel(result.runId).catch((err: unknown) => {
              log.warn('registration cancel failed:', err);
            });
          }
          return;
        }
        if (!result.ok || !result.verificationUrl || !result.expiresIn) {
          clearLocalRegistration();
          if (result.error === 'CANCELLED') {
            setPhase('cancelled');
            setErrorMessage(null);
            return;
          }
          setPhase('error');
          setErrorMessage(result.error ?? t('logic.errors.registrationFailed'));
          return;
        }

        const deadline = Date.now() + result.expiresIn * 1000;
        if (result.runId !== undefined) mainRunIdRef.current = result.runId;
        const dataUrl = await QRCode.toDataURL(result.verificationUrl, {
          margin: 1,
          width: 180,
          color: getQrColors(),
        });
        if (generationRef.current !== runId) return;

        setVerificationUrl(result.verificationUrl);
        setQrPageUrl(result.qrPageUrl ?? result.verificationUrl);
        setExpiresAt(deadline);
        setNow(Date.now());
        setQrDataUrl(dataUrl);
        setPhase('qr');
      } catch (err) {
        if (generationRef.current !== runId) return;
        clearLocalRegistration();
        const msg =
          extractIpcError(err)?.message ?? (err instanceof Error ? err.message : String(err));
        if (msg.includes('CANCELLED')) {
          setPhase('cancelled');
          setErrorMessage(null);
          return;
        }
        log.error('registration begin failed:', msg);
        setPhase('error');
        setErrorMessage(msg);
      }
    } finally {
      if (beginInFlightRef.current === token) beginInFlightRef.current = null;
    }
  }, [clearLocalRegistration, resolvedTransport, t]);

  const cancelRegistration = useCallback(async () => {
    const runId = ++generationRef.current;
    const mainRunId = mainRunIdRef.current;
    activeRunRef.current = null;
    mainRunIdRef.current = null;
    setPhase('cancelled');
    setErrorMessage(null);
    if (mainRunId === null) return;
    try {
      await resolvedTransport.cancel(mainRunId);
    } catch (err) {
      if (generationRef.current !== runId) return;
      setPhase('error');
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  }, [resolvedTransport]);

  return {
    phase,
    verificationUrl,
    qrPageUrl,
    expiresAt,
    qrDataUrl,
    errorMessage,
    secondsLeft,
    beginRegistration,
    cancelRegistration,
  };
}
