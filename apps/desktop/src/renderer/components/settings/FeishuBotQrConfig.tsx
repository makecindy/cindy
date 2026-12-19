import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { ExternalLink, QrCode } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Spinner } from '@/components/ui/spinner';
import type { FeishuBotService } from '@/hooks/useFeishuBot';
import {
  useFeishuBotRegistration,
  type FeishuBotRegistrationTransport,
} from '@/hooks/useFeishuBotRegistration';

const SERVICES = ['feishu', 'lark'] as const;

import { FeishuCardSetupLinks } from './FeishuCardSetupLinks';

export function FeishuBotQrConfig({
  service,
  setService,
  transport,
  onConnected,
  onSwitchToManual,
}: {
  service: FeishuBotService;
  setService: (service: FeishuBotService) => void;
  transport?: FeishuBotRegistrationTransport;
  onConnected?: () => void;
  onSwitchToManual?: () => void;
}) {
  const { t } = useTranslation();
  const registration = useFeishuBotRegistration(service, transport);
  const connectedRef = useRef(onConnected);
  connectedRef.current = onConnected;
  useEffect(() => {
    if (registration.phase === 'success') connectedRef.current?.();
  }, [registration.phase]);
  const { phase, qrDataUrl, verificationUrl, userCode, secondsLeft, errorMessage } = registration;
  const isStarting = phase === 'starting';
  const isAuthorizing = phase === 'qr';
  const canRetry = phase === 'expired' || phase === 'error' || phase === 'cancelled';
  const isConnecting = phase === 'success';

  return (
    <div className="flex flex-col gap-3">
      <fieldset className="flex flex-col gap-2">
        <legend className="text-12 font-medium text-[var(--settings-section-desc)]">
          {t('settings.feishuBot.serviceLabel')}
        </legend>
        <SegmentedControl
          data-settings-search-action="Choose Feishu or Lark for authorization"
          aria-label={t('settings.feishuBot.serviceAria')}
          value={service}
          onValueChange={setService}
          options={SERVICES.map((value) => ({
            value,
            label: t('settings.feishuBot.services.' + value),
          }))}
          fullWidth
          height={44}
          optionHeight={34}
        />
      </fieldset>
      <p className="text-13 leading-relaxed text-[var(--settings-section-desc)]">
        {t('settings.feishuBot.qr.description')}
      </p>
      <FeishuCardSetupLinks service={service} />
      {isAuthorizing && qrDataUrl && (
        <div className="flex flex-col items-center gap-3 py-2">
          <img
            src={qrDataUrl}
            alt={t('settings.feishuBot.qr.qrAlt')}
            width={180}
            height={180}
            className="max-w-full"
          />
          <span className="select-all text-13 font-medium text-[var(--settings-section-title)]">
            {userCode}
          </span>
          <span className="text-12 text-[var(--settings-section-desc)]" role="status">
            {t('settings.feishuBot.qr.expiresIn', { seconds: secondsLeft })}
          </span>
        </div>
      )}
      {isConnecting && (
        <div
          className="flex items-center gap-2 text-13 text-[var(--settings-section-desc)]"
          role="status"
        >
          <Spinner size={16} />
          {t('settings.feishuBot.qr.connecting')}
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
      {isAuthorizing && verificationUrl ? (
        <div className="flex flex-wrap gap-2">
          <Button
            data-settings-search-action="Open the Feishu / Lark authorization link"
            type="button"
            variant="cta"
            size="lg"
            onClick={() => void window.electronAPI.openExternal(verificationUrl)}
          >
            <ExternalLink size={16} />
            {t('settings.feishuBot.qr.openLink')}
          </Button>
          <Button
            data-settings-search-action="Cancel the Feishu / Lark authorization"
            type="button"
            tone="quiet"
            size="lg"
            onClick={() => void registration.cancelRegistration()}
          >
            {t('settings.feishuBot.qr.cancel')}
          </Button>
        </div>
      ) : !isConnecting ? (
        <Button
          data-settings-search-action="Start Feishu / Lark QR authorization"
          type="button"
          variant="cta"
          size="lg"
          loading={isStarting}
          disabled={isStarting}
          onClick={() => void registration.beginRegistration()}
          className="w-full"
        >
          <QrCode size={16} />
          {t(canRetry ? 'settings.feishuBot.qr.retry' : 'settings.feishuBot.qr.begin')}
        </Button>
      ) : null}
      {onSwitchToManual && !isConnecting ? (
        <div className="flex justify-center pt-1">
          <button
            type="button"
            data-settings-search-action="Switch Feishu / Lark onboarding to manual credential entry"
            onClick={onSwitchToManual}
            className="cursor-pointer bg-transparent p-0 text-12 font-medium text-[var(--settings-source-link)] underline decoration-[var(--settings-source-link)] decoration-1 underline-offset-2"
          >
            {t('settings.feishuBot.qr.switchToManual')}
          </button>
        </div>
      ) : null}
    </div>
  );
}
