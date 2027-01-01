import { useAskRepositoryTrust } from '@/hooks/useAskRepositoryTrust';
import { Button } from '@/components/ui/button';

import * as AlertDialog from '@radix-ui/react-alert-dialog';
import { Eye, EyeOff, FolderOpen, ShieldAlert } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { cn } from '@/lib/utils';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import { emitRefresh } from '@/lib/sessionsBus';
import { extractIpcError } from '@/utils/ipcError';
import { getDraft, getFastModeForModel } from '@/state/newMakerDraft';
import appI18n from 'i18next';
import { Checkbox } from '@/components/ui/checkbox';

const log = createLogger('SessionShareImportWizard');

type WizardStep = 'picking' | 'password' | 'preview' | 'conflict' | 'committing' | 'done';

export interface SessionShareImportWizardProps {
  open: boolean;
  initialFilePath?: string | null;
  onOpenChange: (open: boolean) => void;
}

export function SessionShareImportWizard({
  open,
  initialFilePath,
  onOpenChange,
}: SessionShareImportWizardProps) {
  const { t } = useTranslation();
  const replaceUnavailable = window.electronAPI?.hostClientMode === true;
  const navigate = useNavigate();
  const [step, setStep] = useState<WizardStep>('picking');
  const [draftId, setDraftId] = useState<string | null>(null);
  const [preview, setPreview] = useState<SessionSharePreview | null>(null);
  const [password, setPassword] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [passwordError, setPasswordError] = useState(false);
  const [unlocking, setUnlocking] = useState(false);
  const [workingDir, setWorkingDir] = useState('');
  const [useWorktree, setUseWorktree] = useState(false);
  const [result, setResult] = useState<{
    sessionId: string;
    fidelity: 'full' | 'partial' | 'db-only';
    notes: string[];
    orcaWorkers: number;
  } | null>(null);
  const startedRef = useRef(false);
  const draftIdRef = useRef<string | null>(null);

  useEffect(() => {
    draftIdRef.current = draftId;
  }, [draftId]);

  useEffect(() => {
    return () => {
      const activeDraftId = draftIdRef.current;
      if (activeDraftId) {
        void window.electronAPI.localDb.sessionShare.cancel({ draftId: activeDraftId });
      }
    };
  }, []);

  const closeAndReset = useCallback(
    (opts?: { keepDraft?: boolean }) => {
      if (draftId && !opts?.keepDraft) {
        void window.electronAPI.localDb.sessionShare.cancel({ draftId });
      }
      draftIdRef.current = null;
      setStep('picking');
      setDraftId(null);
      setPreview(null);
      setPassword('');
      setShowPass(false);
      setPasswordError(false);
      setUnlocking(false);
      setWorkingDir('');
      setUseWorktree(false);
      setResult(null);
      startedRef.current = false;
      onOpenChange(false);
    },
    [draftId, onOpenChange],
  );

  const handleError = useCallback(
    (err: unknown) => {
      log.warn('session share import failed', err);
      const ipcError = extractIpcError(err);
      toast.error(
        ipcError
          ? t(`sessionShare.error.${ipcError.code}`, t('sessionShare.import.failed'))
          : t('sessionShare.import.failed'),
      );
    },
    [t],
  );

  useEffect(() => {
    if (!open || startedRef.current) return;
    startedRef.current = true;
    let disposed = false;
    void (async () => {
      try {
        const res = await window.electronAPI.localDb.sessionShare.inspect(
          initialFilePath ? { filePath: initialFilePath } : undefined,
        );
        if (disposed) {
          if ('draftId' in res) {
            void window.electronAPI.localDb.sessionShare.cancel({ draftId: res.draftId });
          }
          return;
        }
        if ('status' in res && res.status === 'canceled') {
          closeAndReset();
          return;
        }
        if ('encrypted' in res && res.encrypted) {
          draftIdRef.current = res.draftId;
          setDraftId(res.draftId);
          setStep('password');
          return;
        }
        if ('encrypted' in res && !res.encrypted) {
          draftIdRef.current = res.draftId;
          setDraftId(res.draftId);
          setPreview(res.preview);
          setStep('preview');
        }
      } catch (err) {
        if (disposed) return;
        handleError(err);
        closeAndReset();
      }
    })();
    return () => {
      disposed = true;
    };
  }, [open, initialFilePath, closeAndReset, handleError]);

  const handleUnlock = useCallback(async () => {
    if (!draftId || !password) return;
    setUnlocking(true);
    setPasswordError(false);
    try {
      const res = await window.electronAPI.localDb.sessionShare.unlock({ draftId, password });
      setPreview(res);
      setStep('preview');
    } catch (err) {
      const ipcError = extractIpcError(err);
      if (ipcError?.code === 'SHARE_PASSWORD_WRONG') {
        setPasswordError(true);
      } else {
        handleError(err);
        closeAndReset();
      }
    } finally {
      setUnlocking(false);
    }
  }, [draftId, password, closeAndReset, handleError]);

  const askTrust = useAskRepositoryTrust();
  const handlePickWorkdir = useCallback(async () => {
    const res = await window.electronAPI.dialog.showOpenDirectory(draftId && replaceUnavailable ? { sessionShareDraftId: draftId } : undefined);
    if (!res.success || !res.path) return;
    if (!(await askTrust(res.path)) || draftIdRef.current !== draftId) return;
    setWorkingDir(res.path);
  }, [askTrust, draftId, replaceUnavailable]);

  const handleCommit = useCallback(
    async (overwrite = false) => {
      if (!draftId) return;
      setStep('committing');
      try {
        const isAcp = preview?.agentKind === 'acp';
        const vendor = preview?.agentKind === 'codex' || preview?.agentKind === 'pi'
          ? preview.agentKind
          : 'cc';
        const prefs = isAcp ? null : getDraft().lastByVendor[vendor];
        const res = await window.electronAPI.localDb.sessionShare.commit({
          draftId,
          ...(preview?.workspaceKind === 'project' ? { workingDir } : {}),
          ...(prefs
            ? {
                draftPrefs: {
                  model: prefs.model,
                  effort: prefs.effort,
                  permissionMode: prefs.permissionMode,
                  planMode: prefs.planMode,
                  fastMode: getFastModeForModel(prefs.model),
                  providerId: prefs.providerId ?? null,
                },
              }
            : {}),
          ...(preview?.workspaceKind === 'project' && useWorktree ? { useWorktree: true } : {}),
          ...(overwrite ? { overwrite: true } : {}),
        });
        setResult(res);
        setStep('done');
        emitRefresh();
      } catch (err) {
        const ipcError = extractIpcError(err);
        if (ipcError?.code === 'SHARE_CONFLICT' && !overwrite) {
          setStep('conflict');
          return;
        }
        handleError(err);
        setStep('preview');
      }
    },
    [draftId, preview, workingDir, useWorktree, handleError],
  );

  const handleOpenSession = useCallback(() => {
    const sessionId = result?.sessionId;
    closeAndReset({ keepDraft: true });
    if (sessionId) navigate(`/cc-agent/${sessionId}`);
  }, [result, closeAndReset, navigate]);

  const needWorkdir = preview?.workspaceKind === 'project';
  const canCommit = step === 'preview' && (!needWorkdir || workingDir.trim().length > 0);
  const busy = step === 'committing' || unlocking;

  if (!open || step === 'picking') return null;

  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) closeAndReset();
      }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Overlay
          className={cn(
            'modal-scrim fixed inset-0 z-modal',
          )}
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        />
        <AlertDialog.Content
          className={cn(
            'modal-panel fixed left-1/2 top-1/2 z-modal -translate-x-1/2 -translate-y-1/2',
            'w-full max-w-[480px] p-4',
          )}
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          onEscapeKeyDown={(e) => {
            if (busy) e.preventDefault();
          }}
        >
          <AlertDialog.Title className="text-lg font-medium text-[var(--confirm-title)]">
            {t('sessionShare.import.title')}
          </AlertDialog.Title>

          {step === 'password' && (
            <div className="mt-3 flex flex-col gap-2">
              <AlertDialog.Description className="text-sm text-[var(--confirm-desc)]">
                {t('sessionShare.import.passwordPrompt')}
              </AlertDialog.Description>
              <div className="relative">
                <input
                  data-settings-search-action="Enters the password that unlocks an imported task package"
                  type={showPass ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    setPasswordError(false);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && password && !unlocking) void handleUnlock();
                  }}
                  placeholder={t('sessionShare.import.passwordPlaceholder')}
                  autoFocus
                  disabled={unlocking}
                  className="h-8 w-full rounded-full border bg-transparent px-2 pr-8 text-sm outline-none"
                  style={{
                    borderColor: passwordError ? 'var(--error-border)' : 'var(--border-default)',
                    color: 'var(--confirm-title)',
                  }}
                />
                <button
                  type="button"
                  onClick={() => setShowPass((v) => !v)}
                  aria-label={t(showPass ? 'sessionShare.export.hidePassword' : 'sessionShare.export.showPassword')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
                >
                  {showPass ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
              {passwordError && (
                <p className="text-xs" style={{ color: 'var(--error-fg)' }}>
                  {t('sessionShare.error.SHARE_PASSWORD_WRONG')}
                </p>
              )}
            </div>
          )}

          {(step === 'preview' || step === 'committing') && preview && (
            <div className="mt-3 flex flex-col gap-3">
              <div
                className="rounded-lg p-3 text-sm"
                style={{ backgroundColor: 'var(--surface-chip)', color: 'var(--confirm-title)' }}
              >
                <p className="font-medium truncate">{preview.title}</p>
                <p className="mt-1 text-xs text-[var(--text-tertiary)]">
                  {t('sessionShare.import.previewMeta', {
                    agent: preview.agentKind === 'cc'
                      ? 'Claude Code'
                      : preview.agentKind === 'pi'
                        ? 'Pi'
                        : preview.agentKind === 'acp'
                          ? t('newChat.pluginEngines.genericName')
                          : 'Codex',
                    count: preview.messageCount,
                    exportedAt: new Date(preview.exportedAt).toLocaleString(appI18n.language),
                  })}
                </p>
                {preview.orcaWorkerCount > 0 && (
                  <p className="mt-1 text-xs text-[var(--text-tertiary)]">
                    {t('sessionShare.import.previewOrca', { count: preview.orcaWorkerCount })}
                  </p>
                )}
                <p className="mt-1 text-xs text-[var(--text-tertiary)]">
                  {t(`sessionShare.fidelity.${preview.fidelity}`)}
                </p>
              </div>

              <div className="flex items-start gap-2 rounded-lg bg-[var(--warning-bg-soft)] px-3 py-2">
                <ShieldAlert
                  size={14}
                  className="mt-0.5 shrink-0 text-[var(--confirm-desc)]"
                  aria-hidden
                />
                <p className="text-xs text-[var(--confirm-desc)]">
                  {t('sessionShare.import.riskWarning')}
                </p>
              </div>

              {needWorkdir && (
                <div className="flex flex-col gap-1.5">
                  <p className="break-words text-sm text-[var(--confirm-desc)]">
                    {t('sessionShare.import.workdirHint', {
                      originalDir: preview.originalWorkingDir ?? '-',
                    })}
                  </p>
                  <div className="flex items-center gap-2">
                    <div
                      title={workingDir || undefined}
                      className="h-8 min-w-0 flex-1 truncate rounded-full border px-2 text-sm leading-8"
                      style={{
                        borderColor: 'var(--border-default)',
                        color: workingDir ? 'var(--confirm-title)' : 'var(--text-tertiary)',
                      }}
                    >
                      {workingDir || t('sessionShare.import.workdirEmpty')}
                    </div>
                    <Button
                      variant="secondary"
                      size="md"
                      compact
                      palette="confirmation"
                      type="button"
                      onClick={() => void handlePickWorkdir()}
                      disabled={busy}
                    >
                      <FolderOpen size={14} aria-hidden />
                      {t('sessionShare.import.pickWorkdir')}
                    </Button>
                  </div>
                  <label className="mt-1 flex cursor-pointer select-none items-start gap-2">
                    <Checkbox
                      data-settings-search-action="Chooses whether an imported task runs in its own worktree"
                      checked={useWorktree}
                      onChange={(e) => setUseWorktree(e.target.checked)}
                      disabled={busy}
                      className="mt-0.5"
                    />
                    <span className="flex flex-col gap-0.5">
                      <span className="text-sm text-[var(--confirm-title)]">
                        {t('sessionShare.import.useWorktree')}
                      </span>
                      <span className="text-xs text-[var(--text-tertiary)]">
                        {t('sessionShare.import.useWorktreeHint')}
                      </span>
                    </span>
                  </label>
                </div>
              )}
            </div>
          )}

          {step === 'conflict' && (
            <div className="mt-3 flex flex-col gap-2">
              <p className="text-sm font-medium text-[var(--confirm-title)]">
                {t('sessionShare.import.conflictTitle')}
              </p>
              <AlertDialog.Description className="text-sm text-[var(--confirm-desc)]">
                {t(replaceUnavailable ? 'sessionShare.import.conflictBodyReplaceUnavailable' : 'sessionShare.import.conflictBody')}
              </AlertDialog.Description>
            </div>
          )}

          {step === 'done' && result && (
            <div className="mt-3 flex flex-col gap-2">
              <p className="text-sm text-[var(--confirm-title)]">
                {t('sessionShare.import.doneTitle')}
              </p>
              <p className="text-sm text-[var(--confirm-desc)]">
                {t(`sessionShare.fidelityResult.${result.fidelity}`)}
              </p>
              {result.orcaWorkers > 0 && (
                <p className="text-sm text-[var(--confirm-desc)]">
                  {t('sessionShare.import.doneOrca', { count: result.orcaWorkers })}
                </p>
              )}
              {result.notes.map((note) => (
                <p key={note} className="text-xs text-[var(--text-tertiary)]">
                  {t(`sessionShare.note.${note}`, note)}
                </p>
              ))}
            </div>
          )}

          <div className="mt-5 flex justify-end gap-2">
            {step !== 'done' && step !== 'conflict' && (
              <AlertDialog.Cancel asChild>
                <Button
                  variant="secondary"
                  size="md"
                  compact
                  palette="confirmation"
                  type="button"
                  disabled={busy}
                >
                  {t('sessionShare.import.cancel')}
                </Button>
              </AlertDialog.Cancel>
            )}

            {step === 'password' && (
              <Button
                variant="cta"
                size="md"
                compact
                palette="confirmation"
                loading={unlocking}
                type="button"
                disabled={!password || unlocking}
                onClick={() => void handleUnlock()}
              >
                {unlocking && <Spinner size={14} />}
                {t('sessionShare.import.unlock')}
              </Button>
            )}

            {step === 'conflict' && (
              <>
                <Button
                  variant="secondary"
                  size="md"
                  compact
                  palette="confirmation"
                  type="button"
                  onClick={() => setStep('preview')}
                >
                  {t('sessionShare.import.conflictCancel')}
                </Button>
                {!replaceUnavailable && (
                  <Button
                    variant="cta"
                    size="md"
                    compact
                    palette="confirmation"
                    type="button"
                    onClick={() => void handleCommit(true)}
                  >
                    {t('sessionShare.import.conflictOverwrite')}
                  </Button>
                )}
              </>
            )}

            {(step === 'preview' || step === 'committing') && (
              <Button
                variant="cta"
                size="md"
                compact
                palette="confirmation"
                loading={step === 'committing'}
                type="button"
                disabled={!canCommit || busy}
                onClick={() => void handleCommit()}
              >
                {step === 'committing' && <Spinner size={14} />}
                {t('sessionShare.import.confirm')}
              </Button>
            )}

            {step === 'done' && (
              <>
                <Button
                  variant="secondary"
                  size="md"
                  compact
                  palette="confirmation"
                  type="button"
                  onClick={() => closeAndReset({ keepDraft: true })}
                >
                  {t('sessionShare.import.close')}
                </Button>
                <Button
                  variant="cta"
                  size="md"
                  compact
                  palette="confirmation"
                  type="button"
                  onClick={handleOpenSession}
                >
                  {t('sessionShare.import.openSession')}
                </Button>
              </>
            )}
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
