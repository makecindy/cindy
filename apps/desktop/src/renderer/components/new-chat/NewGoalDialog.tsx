import { Button } from '@/components/ui/button';

import * as AlertDialog from '@radix-ui/react-alert-dialog';
import { AlertTriangle } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { goalApiFor } from '@/lib/makerTransport';
import { createLogger } from '@/lib/logger';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { resolveGoalIpcErrorMessage } from '@/lib/remoteCapabilityNotices';
import { extractIpcError } from '@/utils/ipcError';
import { isWritableDirectoryGrantErrorCode } from '../../../shared/writableDirectoryGrantError';
import { GoalAdvancedLimits, DEFAULT_GOAL_LIMITS, type GoalLimitValues } from './GoalAdvancedLimits';
import { ListComposerTextarea } from './ListComposerTextarea';
import { FieldVoiceInputNotice } from '@/voice-input/FieldVoiceInputNotice';
import { useFieldVoiceInput } from '@/voice-input/useFieldVoiceInput';
import { VoiceInputButton } from '@/voice-input/VoiceInputButton';

const log = createLogger('NewGoalDialog');

interface NewGoalDialogProps {
  sessionId?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreate?: (objective: string, limits: GoalLimitValues) => Promise<void>;
  initialObjective?: string;
  onCreated?: () => void;
  hasExcludedDraftAttachments?: boolean;
  creationProgress?: ReactNode;
  creationRecovery?: ReactNode;
  creationRecoveryBusy?: boolean;
}

interface GoalCreationError {
  message: string;
  pickerAuthorization: boolean;
}

export function NewGoalDialog({ sessionId, open, onOpenChange, onCreate, initialObjective, onCreated, hasExcludedDraftAttachments = false, creationProgress, creationRecovery, creationRecoveryBusy = false }: NewGoalDialogProps): React.ReactElement {
  const { t, i18n } = useTranslation();
  const [objective, setObjective] = useState('');
  const [limits, setLimits] = useState<GoalLimitValues>(DEFAULT_GOAL_LIMITS);
  const [saving, setSaving] = useState(false);
  const [stoppingVoice, setStoppingVoice] = useState(false);
  const [error, setError] = useState<GoalCreationError | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const submittingRef = useRef(false);

  const voice = useFieldVoiceInput({
    draftKey: `new-goal:${sessionId ?? 'draft'}:${open}`,
    inputRef: textareaRef,
    value: objective,
    onChange: (next) => setObjective(next),
    active: open,
    disabled: saving || creationRecoveryBusy,
  });

  useEffect(() => {
    if (open) {
      setObjective(initialObjective ?? '');
    } else {
      setObjective('');
      setLimits(DEFAULT_GOAL_LIMITS);
      setError(null);
      setSaving(false);
      setStoppingVoice(false);
      submittingRef.current = false;
    }
  }, [open]);

  useEffect(() => {
    if (creationRecovery) {
      setError((current) => current?.pickerAuthorization ? null : current);
    }
  }, [creationRecovery, error?.pickerAuthorization]);

  const trimmed = voice.displayText.trim();
  const busy = saving || stoppingVoice;

  const save = async () => {
    if (!trimmed || busy || submittingRef.current || creationRecoveryBusy) return;
    submittingRef.current = true;
    let nextObjective = objective;
    if (voice.isBusy) {
      setStoppingVoice(true);
      try {
        const stoppedObjective = await voice.stop();
        if (stoppedObjective === null) {
          submittingRef.current = false;
          return;
        }
        nextObjective = stoppedObjective;
      } finally {
        setStoppingVoice(false);
      }
    }
    const finalTrimmed = nextObjective.trim();
    if (!finalTrimmed) {
      submittingRef.current = false;
      return;
    }
    setSaving(true);
    setError(null);
    const remote = !!sessionId && !!getStickySessionDeviceId(sessionId);
    try {
      if (sessionId) {
        await goalApiFor(sessionId).setGoal({ sessionId, objective: finalTrimmed, limits });
      } else if (onCreate) {
        await onCreate(finalTrimmed, limits);
      }
      onCreated?.();
      onOpenChange(false);
    } catch (err) {
      if (remote) log.warn('[goal dialog] remote setGoal failed', err);
      const ipcError = extractIpcError(err);
      setError({
        message: resolveGoalIpcErrorMessage(err, {
          channel: 'maker:goal:set',
          fallbackKey: 'goal.newGoalDialog.failed',
          remote,
          preservePlainError: true,
          t,
          exists: (key) => i18n.exists(key),
        }),
        pickerAuthorization: isWritableDirectoryGrantErrorCode(ipcError?.code),
      });
    } finally {
      submittingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <AlertDialog.Content
          className="modal-panel fixed left-1/2 top-1/2 z-modal-raised flex w-[min(460px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col gap-4 p-4"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            textareaRef.current?.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (busy || voice.isBusy) event.preventDefault();
          }}
        >
          <AlertDialog.Title className="text-15 font-medium" style={{ color: 'var(--text-primary)' }}>
            {t('goal.newGoalDialog.title')}
          </AlertDialog.Title>
          <AlertDialog.Description className="text-12 leading-5" style={{ color: 'var(--confirm-desc)' }}>
            {t('goal.newGoalDialog.description')}
          </AlertDialog.Description>
          <div className="flex flex-col gap-1.5">
            <div
              className="flex flex-col rounded-xl border"
              style={{
                backgroundColor: 'var(--settings-input-bg)',
                borderColor: 'var(--settings-input-border)',
              }}
            >
              <ListComposerTextarea
                ref={textareaRef}
                value={voice.displayText}
                readOnly={voice.isBusy}
                placeholder={t('goal.newGoalDialog.placeholder')}
                onChange={(event) => setObjective(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void save();
                  }
                }}
                className="min-h-[96px] w-full resize-none bg-transparent px-2.5 pt-2.5 pb-1 text-13 leading-5 outline-none placeholder:text-[var(--text-placeholder)]"
                style={{ color: 'var(--settings-input-text)' }}
              />
              <div className="flex items-center justify-end px-2 pb-2 pt-1">
                <VoiceInputButton {...voice.buttonProps} testId="new-goal-voice" tipSide="top" />
              </div>
            </div>
            <FieldVoiceInputNotice {...voice.noticeProps} />
          </div>
          {hasExcludedDraftAttachments && (
            <div
              role="note"
              className="flex items-start gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--warning-bg-soft)] px-3 py-2 text-12 leading-[1.5] text-[var(--text-secondary)]"
            >
              <AlertTriangle size={14} aria-hidden className="mt-0.5 shrink-0 text-[var(--warning-fg)]" />
              <span>{t('goal.newGoalDialog.attachmentsNotIncluded')}</span>
            </div>
          )}
          <GoalAdvancedLimits value={limits} onChange={setLimits} />
          {creationProgress}
          {creationRecovery}
          {error && !(error.pickerAuthorization && creationRecovery) && (
            <div className="text-12" style={{ color: 'var(--error-fg)' }}>
              {error.pickerAuthorization ? t('goal.newGoalDialog.failed') : error.message}
            </div>
          )}
          <div className="flex justify-end gap-2">
            <AlertDialog.Cancel asChild>
              <Button variant="secondary" size="md" compact type="button"
                disabled={busy}
              >
                {t('goal.newGoalDialog.cancel')}
              </Button>
            </AlertDialog.Cancel>
            <Button
              variant="cta"
              size="md"
              compact
              loading={busy}
              type="button"
              disabled={busy || creationRecoveryBusy || !trimmed}
              onClick={() => {
                void save();
              }}
            >
              { t('goal.newGoalDialog.start')}
            </Button>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
