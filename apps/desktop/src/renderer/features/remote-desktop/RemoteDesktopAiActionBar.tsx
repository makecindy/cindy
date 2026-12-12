import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Camera, CheckCircle2, Lock } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';

export interface RemoteDesktopAiActionBarProps {
  ready: boolean;
  closing: boolean;
  sensitiveHandoffActive: boolean;
  frameCaptureSupported?: boolean;
  onSendFrameToTask: () => Promise<void>;
  onHandBackToAgent: () => Promise<void>;
}

export function RemoteDesktopAiActionBar({
  ready,
  closing,
  sensitiveHandoffActive,
  frameCaptureSupported = true,
  onSendFrameToTask,
  onHandBackToAgent,
}: RemoteDesktopAiActionBarProps) {
  const { t } = useTranslation();
  const [busyAction, setBusyAction] = useState<'frame' | 'handBack' | null>(null);

  const captureDisabled =
    !frameCaptureSupported || !ready || closing || sensitiveHandoffActive || busyAction !== null;
  const handBackDisabled = !ready || closing || busyAction !== null;

  const captureTip = sensitiveHandoffActive
    ? t('remoteDesktop.aiBar.captureBlockedSensitive')
    : t('remoteDesktop.aiBar.sendFrameHint');

  const handleSendFrame = () => {
    if (captureDisabled) return;
    setBusyAction('frame');
    void onSendFrameToTask().finally(() => setBusyAction(null));
  };

  const handleHandBack = () => {
    if (handBackDisabled) return;
    setBusyAction('handBack');
    void onHandBackToAgent().finally(() => setBusyAction(null));
  };

  return (
    <div
      data-testid="remote-desktop-ai-action-bar"
      role="toolbar"
      aria-label={t('remoteDesktop.aiBar.ariaLabel')}
      className="remote-viewer-ai-bar"
    >
      {frameCaptureSupported && (
        <Tip text={captureTip} side="top">
          <span className="inline-flex">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              compact
              disabled={captureDisabled}
              loading={busyAction === 'frame'}
              onClick={handleSendFrame}
              data-testid="remote-desktop-ai-send-frame"
            >
              {sensitiveHandoffActive ? (
                <Lock size={13} aria-hidden />
              ) : (
                <Camera size={13} aria-hidden />
              )}
              {t('remoteDesktop.aiBar.sendFrame')}
            </Button>
          </span>
        </Tip>
      )}
      <Tip text={t('remoteDesktop.aiBar.handBackHint')} side="top">
        <Button
          type="button"
          variant="primary"
          size="sm"
          compact
          disabled={handBackDisabled}
          loading={busyAction === 'handBack'}
          onClick={handleHandBack}
          data-testid="remote-desktop-ai-hand-back"
        >
          <CheckCircle2 size={13} aria-hidden />
          {t('remoteDesktop.aiBar.handBack')}
        </Button>
      </Tip>
    </div>
  );
}
