import * as Dialog from '@radix-ui/react-dialog';
import { useEffect, useState } from 'react';
import { Check, Circle, AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { hasActiveReconnectWindow, type CloudComputerMachine } from '../../../shared/cloudComputer';
import type { CloudComputerReconnectOutcome } from './useCloudComputers';

export interface CloudComputerReconnectDialogProps {
  open: boolean;
  machine: CloudComputerMachine | null;
  displayName: string;
  deviceOnline: boolean;
  onOpenChange: (open: boolean) => void;
  onStartReconnect: (machine: CloudComputerMachine) => Promise<CloudComputerReconnectOutcome>;
}

type StepStatus = 'pending' | 'active' | 'done';
type ReconnectErrorCode = Extract<CloudComputerReconnectOutcome, { ok: false }>['code'];

const RECONNECT_ERROR_MESSAGES = {
  UNAVAILABLE: 'cloudComputer.reconnect.errorUnavailable',
  PERMISSION_DENIED: 'cloudComputer.reconnect.errorPermission',
  RESULT_UNKNOWN: 'cloudComputer.operationResultUnknown',
  ACCOUNT_REAUTH_REQUIRED: 'logic.confirm.sessionExpiredDescription',
  PRECONDITION_FAILED: 'ipcError.PRECONDITION_FAILED',
  FAILED: 'cloudComputer.reconnect.errorFailed',
} as const satisfies Record<ReconnectErrorCode, string>;

function remainingMinutes(expiresAt: string | null | undefined, nowMs: number): number | null {
  if (!expiresAt) return null;
  const end = Date.parse(expiresAt);
  if (!Number.isFinite(end)) return null;
  const diff = end - nowMs;
  if (diff <= 0) return 0;
  return Math.max(1, Math.ceil(diff / 60_000));
}

/**
 * 云主机登录失效一键重新连接弹窗（云主机专属）。
 *
 * 复用服务端 `POST /api/model-access/personal/cloud-computer/computers/:id/reconnect`
 * 开放 15 分钟单次重连窗口，并实时展示 4 步恢复进度；支持点「后台进行」收起弹窗，
 * 卡片仍继续展示等待状态并在上线后自动完成。
 */
export function CloudComputerReconnectDialog({
  open,
  machine,
  displayName,
  deviceOnline,
  onOpenChange,
  onStartReconnect,
}: CloudComputerReconnectDialogProps) {
  const { t } = useTranslation();
  const [submitting, setSubmitting] = useState(false);
  const [startedInSession, setStartedInSession] = useState(false);
  const [errorCode, setErrorCode] = useState<ReconnectErrorCode | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const activeWindow = machine ? hasActiveReconnectWindow(machine, nowMs) : false;
  const isWaiting = activeWindow && !deviceOnline;
  const isDone = startedInSession && deviceOnline;

  useEffect(() => {
    if (!open) {
      setSubmitting(false);
      setErrorCode(null);
      if (!activeWindow) setStartedInSession(false);
    } else if (activeWindow) {
      setStartedInSession(true);
    }
  }, [activeWindow, open]);

  // Keep the remaining-minutes readout ticking only while the dialog is open and waiting.
  useEffect(() => {
    if (!open || !isWaiting) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [isWaiting, open]);

  if (!machine) return null;

  const minutesLeft = remainingMinutes(machine.reconnect?.expiresAt, nowMs);

  const steps: Array<{ key: string; title: string; detail: string; status: StepStatus }> = [
    {
      key: 'window',
      title: t('cloudComputer.reconnect.steps.windowTitle'),
      detail: t('cloudComputer.reconnect.steps.windowDetail'),
      status: isDone || isWaiting ? 'done' : submitting ? 'active' : 'pending',
    },
    {
      key: 'checkin',
      title: t('cloudComputer.reconnect.steps.checkinTitle'),
      detail:
        isWaiting && minutesLeft !== null
          ? t('cloudComputer.reconnect.steps.checkinRemaining', { minutes: minutesLeft })
          : t('cloudComputer.reconnect.steps.checkinDetail'),
      status: isDone ? 'done' : isWaiting ? 'active' : 'pending',
    },
    {
      key: 'verify',
      title: t('cloudComputer.reconnect.steps.verifyTitle'),
      detail: t('cloudComputer.reconnect.steps.verifyDetail'),
      status: isDone ? 'done' : 'pending',
    },
    {
      key: 'restore',
      title: t('cloudComputer.reconnect.steps.restoreTitle'),
      detail: t('cloudComputer.reconnect.steps.restoreDetail'),
      status: isDone ? 'done' : 'pending',
    },
  ];

  const handleStart = async () => {
    if (submitting) return;
    setSubmitting(true);
    setErrorCode(null);
    try {
      const result = await onStartReconnect(machine);
      if (result.ok) {
        setStartedInSession(true);
        setNowMs(Date.now());
      } else {
        setErrorCode(result.code);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!submitting) onOpenChange(next); }}>
      <Dialog.Portal>
        <Dialog.Overlay
          className="modal-scrim fixed inset-0 z-modal"
          style={WINDOW_DRAG_STYLE}
        >
          <Dialog.Content
            aria-describedby={undefined}
            className="modal-panel fixed inset-0 z-modal m-auto flex h-fit max-h-[85vh] w-[min(460px,calc(100vw-32px))] flex-col p-5 text-[var(--text-primary)]"
            style={WINDOW_NO_DRAG_STYLE}
            onPointerDownOutside={(event) => event.preventDefault()}
            onInteractOutside={(event) => event.preventDefault()}
            onEscapeKeyDown={(event) => { if (submitting) event.preventDefault(); }}
          >
            <div className="shrink-0">
              <Dialog.Title className="text-18 font-medium leading-[1.35] text-[var(--text-primary)]">
                {t('cloudComputer.reconnect.title', { name: displayName })}
              </Dialog.Title>
              <p className="mt-1.5 text-13 leading-[1.5] text-[var(--text-secondary)]">
                {isDone
                  ? t('cloudComputer.reconnect.doneIntro')
                  : isWaiting
                    ? t('cloudComputer.reconnect.waitingIntro')
                    : t('cloudComputer.reconnect.readyIntro')}
              </p>
            </div>

            <div className="mt-4 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain">
              <ol className="flex flex-col gap-2.5 rounded-xl border border-[var(--border-default)] bg-[var(--surface)] p-3.5">
                {steps.map((step) => (
                  <li key={step.key} className="flex items-start gap-2.5">
                    <span
                      className={cn(
                        'mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full',
                        step.status === 'done'
                          ? 'bg-[var(--status-success)] text-[var(--accent-pure-cta-fg)]'
                          : 'text-[var(--text-tertiary)]',
                      )}
                      aria-hidden
                    >
                      {step.status === 'done' ? (
                        <Check size={11} strokeWidth={2.5} />
                      ) : step.status === 'active' ? (
                        <Spinner size={13} />
                      ) : (
                        <Circle size={12} />
                      )}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div
                        className={cn(
                          'text-13 leading-[1.4]',
                          step.status === 'pending'
                            ? 'text-[var(--text-secondary)]'
                            : 'font-medium text-[var(--text-primary)]',
                        )}
                      >
                        {step.title}
                      </div>
                      <div className="mt-0.5 text-12 leading-[1.45] text-[var(--text-tertiary)]">
                        {step.detail}
                      </div>
                    </div>
                  </li>
                ))}
              </ol>

              {errorCode && !(errorCode === 'RESULT_UNKNOWN' && activeWindow) && (
                <div className="flex items-start gap-2 rounded-lg border border-[var(--error-border)] bg-[var(--surface)] px-3 py-2 text-12 text-[var(--error-fg)]">
                  <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden />
                  <span>
                    {t(RECONNECT_ERROR_MESSAGES[errorCode])}
                  </span>
                </div>
              )}
            </div>

            <div className="mt-5 flex shrink-0 items-center justify-end gap-2.5">
              {isDone ? (
                <Button variant="primary" size="lg" onClick={() => onOpenChange(false)}>
                  {t('cloudComputer.reconnect.doneAction')}
                </Button>
              ) : isWaiting ? (
                <Button variant="secondary" size="lg" onClick={() => onOpenChange(false)}>
                  {t('cloudComputer.reconnect.runInBackground')}
                </Button>
              ) : (
                <>
                  <Button
                    variant="secondary"
                    size="lg"
                    disabled={submitting}
                    onClick={() => onOpenChange(false)}
                  >
                    {t('commonUi.confirmDialog.cancel')}
                  </Button>
                  <Button
                    variant="primary"
                    size="lg"
                    loading={submitting}
                    disabled={submitting}
                    onClick={() => void handleStart()}
                  >
                    {t('cloudComputer.reconnect.startAction')}
                  </Button>
                </>
              )}
            </div>
          </Dialog.Content>
        </Dialog.Overlay>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
