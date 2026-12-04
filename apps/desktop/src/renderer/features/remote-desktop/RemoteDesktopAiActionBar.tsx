/**
 * RemoteDesktopAiActionBar —— Desktop 远程桌面视图中的「AI 快捷介入动作条」。
 * ---------------------------------------------------------------------------
 * 提供两个轻量协作动作：
 *  1. 「截当前画面发给当前任务」：抓当前显示帧附到关联/当前任务上下文（复用截图交接通路）。
 *     严禁在敏感 input-handoff 密码输入态（handoff 窗口视图或宿主敏感代输入态）下启用抓帧，
 *     守住 docs/product-rules/input-handoff.md 不留痕红线。
 *  2. 「人工操作完成，交还给 Agent」：一键向关联/当前任务发出明确的交还信号，让 Agent 接手检查。
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Camera, CheckCircle2, Lock } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';

export interface RemoteDesktopAiActionBarProps {
  ready: boolean;
  closing: boolean;
  /** True when this viewer is a sensitive input-handoff view or host is in password handoff mode. */
  sensitiveHandoffActive: boolean;
  /** False for plugin live screens whose external stream lacks verifiable capture boundaries. */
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
