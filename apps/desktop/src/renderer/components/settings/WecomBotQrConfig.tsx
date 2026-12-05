import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { ExternalLink, QrCode } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import {
  useWecomBotRegistration,
  type WecomBotRegistrationTransport,
} from '@/hooks/useWecomBotRegistration';

export function WecomBotQrConfig({
  transport,
  onConnected,
  onSwitchToManual,
}: {
  /** 伙伴页传入自己的 IPC; 设置页不传，走个人 bot 的扫码通道。 */
  transport?: WecomBotRegistrationTransport;
  /** 授权并建连完成（伙伴页据此刷新连接列表并关闭弹窗）。 */
  onConnected?: () => void;
  /** 可选切换回手动填写 Bot ID / Secret 的入口。 */
  onSwitchToManual?: () => void;
}) {
  const { t } = useTranslation();
  const registration = useWecomBotRegistration(transport);
  const connectedRef = useRef(onConnected);
  connectedRef.current = onConnected;
  useEffect(() => {
    if (registration.phase === 'success') connectedRef.current?.();
  }, [registration.phase]);

  const { phase, qrDataUrl, qrPageUrl, verificationUrl, secondsLeft, errorMessage } = registration;
  const isStarting = phase === 'starting';
  const isAuthorizing = phase === 'qr' || phase === 'scanned';
  const isScanned = phase === 'scanned';
  const canRetry = phase === 'expired' || phase === 'error' || phase === 'cancelled';
  const isConnecting = phase === 'success';
  const openUrl = qrPageUrl ?? verificationUrl;

  return (
    <div className="flex flex-col gap-3">
      <p className="text-13 leading-relaxed text-[var(--settings-section-desc)]">
        {t('settings.wecomBot.qr.description')}
      </p>

      {isAuthorizing && qrDataUrl && (
        <div className="flex flex-col items-center gap-3 py-2">
          <img
            src={qrDataUrl}
            alt={t('settings.wecomBot.qr.qrAlt')}
            width={180}
            height={180}
            className="max-w-full rounded-lg"
          />
          {isScanned ? (
            <div
              className="flex items-center gap-2 text-13 font-medium text-[var(--settings-section-title)]"
              role="status"
            >
              <Spinner size={14} />
              {t('settings.wecomBot.qr.scanned')}
            </div>
          ) : null}
          {secondsLeft !== null ? (
            <span className="text-12 text-[var(--settings-section-desc)]" role="status">
              {t('settings.wecomBot.qr.expiresIn', { seconds: secondsLeft })}
            </span>
          ) : null}
        </div>
      )}

      {isConnecting && (
        <div
          className="flex items-center gap-2 text-13 text-[var(--settings-section-desc)]"
          role="status"
        >
          <Spinner size={16} />
          {t('settings.wecomBot.qr.connecting')}
        </div>
      )}

      {phase === 'expired' && (
        <p className="text-13 text-[var(--settings-section-desc)]" role="status">
          {t('logic.errors.qrExpired')}
        </p>
      )}

      {errorMessage && phase === 'error' && (
        <p className="text-13 text-[var(--settings-error-text)]" role="alert">
          {errorMessage}
        </p>
      )}

      {isAuthorizing && openUrl ? (
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button
            data-settings-search-action="Open the WeCom QR authorization page"
            type="button"
            variant="cta"
            size="lg"
            onClick={() => void window.electronAPI.openExternal(openUrl)}
          >
            <ExternalLink size={16} />
            {t('settings.wecomBot.qr.openLink')}
          </Button>
          <Button
            data-settings-search-action="Cancel the WeCom QR authorization"
            type="button"
            tone="quiet"
            size="lg"
            onClick={() => void registration.cancelRegistration()}
          >
            {t('settings.wecomBot.qr.cancel')}
          </Button>
        </div>
      ) : !isConnecting ? (
        <Button
          data-settings-search-action="Start WeCom QR authorization"
          type="button"
          variant="cta"
          size="lg"
          loading={isStarting}
          disabled={isStarting}
          onClick={() => void registration.beginRegistration()}
          className="w-full"
        >
          <QrCode size={16} />
          {t(canRetry ? 'settings.wecomBot.qr.retry' : 'settings.wecomBot.qr.begin')}
        </Button>
      ) : null}

      {onSwitchToManual && !isConnecting ? (
        <div className="flex justify-center pt-1">
          <button
            type="button"
            data-settings-search-action="Switch WeCom onboarding to manual credential entry"
            onClick={onSwitchToManual}
            className="cursor-pointer bg-transparent p-0 text-12 font-medium text-[var(--settings-source-link)] underline decoration-[var(--settings-source-link)] decoration-1 underline-offset-2"
          >
            {t('settings.wecomBot.qr.switchToManual')}
          </button>
        </div>
      ) : null}
    </div>
  );
}
