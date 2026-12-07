import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PiKernelInstallRequest, PiKernelState } from '../../../shared/piKernel';
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { DownloadMeter } from '@/components/ui/download-meter';
import { HARNESS_MENU_ITEM_CLASS, HarnessMenuFootnote, HarnessVersionMenuItem, HarnessVersionMenuRow } from './HarnessVersionMenuRow';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';

function newer(candidate: string | undefined, current: string | null): boolean {
  if (!candidate || !current) return false;
  const a = candidate.split('.').map(Number);
  const b = current.split(/[+-]/, 1)[0].split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  // Upstream candidates are stable releases; the same core version supersedes a prerelease.
  return current.split('+', 1)[0].includes('-');
}

/** One harness, one row. Sources and recovery only appear in the action menu. */
export function PiKernelVersionRow() {
  const { t, i18n } = useTranslation();
  const [state, setState] = useState<PiKernelState | null>(null);
  const [checking, setChecking] = useState(false);
  const [failed, setFailed] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [target, setTarget] = useState<PiKernelInstallRequest | null>(null);
  /** An install whose reply was lost after it was sent: settled from the Host's saved selection. */
  const [verifying, setVerifying] = useState<PiKernelInstallRequest | null>(null);
  const verifyingRef = useRef<PiKernelInstallRequest | null>(null);
  const mounted = useRef(false);
  const generation = useRef(0);
  const checkPending = useRef(false);
  const k = (key: string) => t(`settings.about.piKernel.${key}`);
  // Read through a ref so `refresh` keeps one identity across renders.
  const settle = useRef<(next: PiKernelState) => void>(() => {});
  settle.current = (next: PiKernelState) => {
    const request = verifyingRef.current;
    if (!request || next.operation) return;
    // The Host could not read the selection: nothing is known yet, so keep the target for the
    // next read rather than calling it applied or not.
    if (next.error && !next.selectedVersion) return;
    verifyingRef.current = null;
    setVerifying(null);
    if (next.selectedVersion !== request.version) {
      toast.error(t('settings.about.piKernel.notApplied', { version: request.version }));
    } else if (next.error) {
      // Selected, but the directory it names cannot run: not a usable install.
      toast.error(t('settings.about.piKernel.selectionInvalid'));
    } else {
      const restart = next.restartRequired || next.currentVersion !== request.version;
      toast.success(t(`settings.about.piKernel.${restart ? 'restartRequired' : 'installed'}`, { version: request.version }));
    }
  };
  const refresh = useCallback(async (check = false) => {
    if (checkPending.current) return;
    const id = ++generation.current;
    if (check) { checkPending.current = true; setChecking(true); }
    try {
      const next = await window.electronAPI.maker.piKernel.getState(check);
      if (mounted.current && id === generation.current) { setState(next); setFailed(false); settle.current(next); }
    } catch {
      if (mounted.current && id === generation.current) setFailed(true);
    } finally {
      if (check) { checkPending.current = false; if (mounted.current) setChecking(false); }
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    void refresh().then(() => { if (mounted.current) void refresh(true); });
    const onFocus = () => { void refresh(); };
    window.addEventListener('focus', onFocus);
    // Also observes updates initiated through a managed Pi command.
    const interval = window.setInterval(() => { void refresh(); }, 3_000);
    return () => { mounted.current = false; generation.current++; window.clearInterval(interval); window.removeEventListener('focus', onFocus); };
  }, [refresh]);

  const install = async () => {
    if (!target || installing || state?.operation) return;
    const request = target;
    setTarget(null);
    setInstalling(true);
    ++generation.current;
    try {
      const next = await window.electronAPI.maker.piKernel.install(request);
      if (mounted.current) { ++generation.current; setState(next); setFailed(false); }
      toast.success(t(`settings.about.piKernel.${next.restartRequired ? 'restartRequired' : 'installed'}`, { version: request.version }));
    } catch (error) {
      const detail = extractIpcError(error);
      if (detail?.code === 'RESULT_UNKNOWN') {
        // The Host may have installed and selected it before the reply was lost: not a failure
        // until the Host's saved selection says so. Every later state read settles it.
        verifyingRef.current = request;
        if (mounted.current) setVerifying(request);
        return;
      }
      const reason = detail?.message.replace(/^\[[A-Z_]+\]\s*/, '');
      toast.error(k(reason === 'version-changed' ? 'versionChanged' : reason === 'not-newer' ? 'notNewer'
        : reason === 'version-unknown' ? 'versionUnknown' : reason === 'busy' ? 'busy' : 'installFailed'));
      if (mounted.current) void refresh(true);
    } finally {
      if (mounted.current) { setInstalling(false); void refresh(); }
    }
  };
  const busy = installing || !!verifying || !!state?.operation;
  const upstream = state?.upstream.release;
  const official = state?.official.release;
  const checkError = failed || state?.upstream.error || state?.official.error;
  // What the next start runs, as the selected executable reports it: after a native in-place
  // update that is newer than the saved selection. An older Host reports only the selection.
  // An unusable selection runs nothing; the running kernel is then what an update must beat.
  const current = state?.currentVersion ?? null;
  const next = state?.error ? current : state?.nextVersion ?? state?.selectedVersion ?? current;
  const pendingRestart = !state?.error && !!next && !!current && next !== current;
  const update = newer(upstream?.version, next);
  const status = verifying && !state?.operation ? k('verifying')
    : busy ? k(state?.operation?.phase ?? 'lookup')
    : checking ? k('checking')
    : state?.error ? k('selectionInvalid')
    : pendingRestart ? t('settings.about.piKernel.selectedRestart', { version: next })
    : checkError ? k('checkFailed') : update ? k('available') : '';

  return <>
    <HarnessVersionMenuRow label={t('settings.about.piVersionLabel')} manageLabel={k('manage')} testId="pi-kernel-row"
      version={state?.currentVersion ?? t(`settings.about.version.${state ? 'notReady' : failed ? 'unknown' : 'loading'}`)}
      status={status} pending={busy || checking}>
      <HarnessVersionMenuItem label={k('update')} version={upstream?.version} disabled={busy || !upstream || (!!next && !newer(upstream.version, next))} onSelect={() => upstream && setTarget({ source: 'upstream', version: upstream.version })} />
      <HarnessVersionMenuItem label={k('restore')} version={official?.version} disabled={busy || !official} onSelect={() => official && setTarget({ source: 'official', version: official.version })} />
      <DropdownMenuSeparator />
      <DropdownMenuItem className={HARNESS_MENU_ITEM_CLASS} disabled={busy || checking} onSelect={() => void refresh(true)}>{checking ? k('checking') : k('check')}</DropdownMenuItem>
      <DropdownMenuItem className={HARNESS_MENU_ITEM_CLASS} disabled={!upstream?.releaseUrl} onSelect={() => {
        if (upstream?.releaseUrl) void window.electronAPI.openExternal(upstream.releaseUrl).then(result => { if (!result.success) toast.error(k('openFailed')); }).catch(() => toast.error(k('openFailed')));
      }}>{k('releaseNotes')}</DropdownMenuItem>
      {state?.upstream.checkedAt && <HarnessMenuFootnote>{t('settings.about.piKernel.checkedAt', { time: new Date(state.upstream.checkedAt).toLocaleString(i18n.language) })}</HarnessMenuFootnote>}
    </HarnessVersionMenuRow>
    {state?.operation?.phase === 'download' && state.operation.download && (
      <div className="px-4 pb-3" data-testid="pi-kernel-download">
        <DownloadMeter label={t('settings.about.piVersionLabel')} progress={state.operation.download} />
      </div>
    )}
    <ConfirmDialog open={!!target} onOpenChange={open => { if (!open) setTarget(null); }}
      title={t(`settings.about.piKernel.${target?.source === 'official' ? 'restoreTitle' : 'updateTitle'}`, { version: target?.version })}
      description={k(target?.source === 'official' ? 'restoreDescription' : 'updateDescription')}
      confirmText={k(target?.source === 'official' ? 'restoreConfirm' : 'updateConfirm')}
      onConfirm={() => void install()} />
  </>;
}
