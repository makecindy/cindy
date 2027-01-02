import { FolderOpen, FolderPlus } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SETTINGS_SECTION_TITLE_CLASS } from '@/components/ui/settings-rows';
import type { DeviceSharePolicy, DeviceShareView } from '../../../shared/deviceShare';
import { notifyDeviceSharesChanged, useDeviceShares } from './useDeviceShares';

type Editor = { kind: 'invite' | 'edit'; shareId?: string; policy: DeviceSharePolicy };
const maxPathLength = 4096;
const initialPolicy: DeviceSharePolicy = { directories: [], worktree: 'optional', maxPermissionMode: 'plan' };

export function DeviceSharePanel() {
  const { t } = useTranslation();
  const api = window.electronAPI.deviceShare;
  const { snapshot, failed, refresh, refreshAfterFailedRevoke } = useDeviceShares(0, true, true);
  const [editor, setEditor] = useState<Editor>();
  const [join, setJoin] = useState<string>();
  const [link, setLink] = useState('');
  const [revoke, setRevoke] = useState<DeviceShareView>();
  const [pending, setPending] = useState<'share' | 'picker'>();
  const [directoryError, setDirectoryError] = useState<'browse' | 'invalid'>();
  const [error, setError] = useState(false);
  const busy = pending !== undefined;
  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setPending('share');
    setError(false);
    try {
      await action();
      notifyDeviceSharesChanged();
    } catch {
      setError(true);
    } finally {
      setPending(undefined);
    }
  };
  const policy = editor?.policy ?? initialPolicy;
  const edit = (patch: Partial<DeviceSharePolicy>) => {
    if (patch.directories) setDirectoryError(undefined);
    if (editor) setEditor({ ...editor, policy: { ...editor.policy, ...patch } });
  };
  const directories = [...new Set(policy.directories.map(dir => dir.trim()).filter(Boolean))];
  const canAddDirectory = policy.directories.length < 16 && policy.directories.every(dir => dir.trim());
  const setDirectory = (index: number, path: string) => {
    const next = [...policy.directories];
    next[index] = path;
    edit({ directories: next });
  };
  const pickDirectory = async (index: number) => {
    if (busy || !editor) return;
    const defaultPath = policy.directories[index]?.trim();
    setPending('picker');
    setDirectoryError(undefined);
    try {
      const { success, path } = await window.electronAPI.dialog.showOpenDirectory(defaultPath ? { defaultPath } : undefined);
      if (!success) {
        setDirectoryError('browse');
        return;
      }
      if (!path || path === defaultPath) return;
      if (directories.includes(path)) {
        if (defaultPath) setDirectoryError('invalid');
        return;
      }
      if (path !== path.trim() || path.length > maxPathLength) {
        setDirectoryError('invalid');
        return;
      }
      setDirectory(index, path);
    } catch {
      setDirectoryError('browse');
    } finally {
      setPending(undefined);
    }
  };
  const save = () => run(async () => {
    if (!editor || !directories.length) return;
    const next = { ...policy, directories };
    if (editor.shareId) await api.update(editor.shareId, next);
    else setLink((await api.create(next)).invitation);
    setEditor(undefined);
  });
  const revokeShare = (shareId: string) => run(async () => {
    try {
      await api.revoke(shareId);
    } catch (error) {
      if (editor?.shareId === shareId) {
        setEditor(undefined);
        setDirectoryError(undefined);
      }
      void refreshAfterFailedRevoke(shareId);
      throw error;
    }
    reset();
    setRevoke(undefined);
  });
  const reset = () => {
    setEditor(undefined);
    setDirectoryError(undefined);
    setJoin(undefined);
    setLink('');
    setError(false);
  };
  return (
    <section className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className={SETTINGS_SECTION_TITLE_CLASS}>{t('deviceShare.title')}</h3>
        <Button className="ml-auto" size="sm" disabled={busy} onClick={() => void refresh()}>{t('deviceShare.refresh')}</Button>
        <Button size="sm" disabled={busy || !snapshot} onClick={() => { reset(); setJoin(''); }}>{t('deviceShare.join')}</Button>
        <Button size="sm" disabled={busy || !snapshot} onClick={() => { reset(); setEditor({ kind: 'invite', policy: initialPolicy }); }}>
          {t('deviceShare.invite')}
        </Button>
      </div>
      {editor && <fieldset disabled={busy} className="flex min-w-0 flex-col gap-3 rounded-xl border border-[var(--border-default)] p-3 text-13">
        <span className="text-[var(--text-description)]">{t(snapshot?.platform === 'linux' ? 'deviceShare.linux' : 'deviceShare.trust')}</span>
        <span>{t('deviceShare.directories')}</span>
        {policy.directories.map((path, index) => (
          <div className="flex items-center gap-2" key={index}>
            <Input className="min-w-0 flex-1" inputClassName="text-ellipsis focus:text-clip" title={path || undefined}
              aria-label={t('deviceShare.directories')} maxLength={maxPathLength} value={path}
              placeholder={t('projectSettings.directoryPath')} autoFocus={!path} onChange={value => setDirectory(index, value)} />
            <Button variant="secondary" size="sm" compact title={t('newChat.folderPicker.selectFolder')} onClick={() => void pickDirectory(index)}>
              <FolderOpen size={14} aria-hidden /><span className="sr-only sm:not-sr-only">{t('newChat.folderPicker.selectFolder')}</span>
            </Button>
            <Button tone="quiet" size="sm" compact
              onClick={() => edit({ directories: policy.directories.filter((_, i) => i !== index) })}>{t('deviceShare.remove')}</Button>
          </div>
        ))}
        {canAddDirectory && <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" compact onClick={() => void pickDirectory(policy.directories.length)}>
            <FolderPlus size={14} aria-hidden />{t('deviceShare.add')}
          </Button>
          <Button tone="quiet" size="sm" compact onClick={() => setDirectory(policy.directories.length, '')}>
            {t('deviceShare.enterPath')}
          </Button>
        </div>}
        {directoryError && <p role="alert" className="text-12 text-[var(--text-danger)]">
          {t(directoryError === 'browse' ? 'newChat.folderPicker.browseFailed' : 'extraDirs.addFailed')}
        </p>}
        <span>{t('deviceShare.permissions')}</span>
        <SegmentedControl aria-label={t('deviceShare.permissions')} value={policy.maxPermissionMode}
          onValueChange={(maxPermissionMode: DeviceSharePolicy['maxPermissionMode']) => edit({
            maxPermissionMode, worktree: maxPermissionMode === 'plan' ? 'disabled' : policy.worktree,
          })}
          options={[
            { value: 'plan', label: t('deviceShare.plan') },
            { value: 'ask', label: t('deviceShare.ask') },
            { value: 'bypassPermissions', label: t('deviceShare.bypassPermissions') },
          ]} />
        <span>{t('deviceShare.tree')}</span>
        <SegmentedControl aria-label={t('deviceShare.tree')} value={policy.worktree}
          onValueChange={(worktree: DeviceSharePolicy['worktree']) => edit({ worktree })}
          options={[
            { value: 'optional', label: t('deviceShare.optional') },
            { value: 'required', label: t('deviceShare.required'), disabled: policy.maxPermissionMode === 'plan' },
            { value: 'disabled', label: t('deviceShare.disabled') },
          ]} />
        <div className="flex justify-end gap-2">
          <Button onClick={reset}>{t('deviceShare.cancel')}</Button>
          <Button variant="cta" disabled={!directories.length} loading={pending === 'share'} onClick={() => void save()}>
            {editor.kind === 'edit' ? t('common.save') : t('deviceShare.generate')}
          </Button>
        </div>
      </fieldset>}
      {link && <div className="flex flex-col gap-2">
        <span className="text-12 text-[var(--text-description)]">{t('deviceShare.oneUse')}</span>
        <Input readOnly value={link} onChange={() => undefined} aria-label={t('deviceShare.invitation')} onFocus={event => event.target.select()} />
        <div className="flex justify-end gap-2">
          <Button onClick={reset}>{t('deviceShare.close')}</Button>
          <Button onClick={() => void navigator.clipboard.writeText(link).catch(() => setError(true))}>{t('deviceShare.copy')}</Button>
        </div>
      </div>}
      {join !== undefined && <div className="flex items-center gap-2">
        <Input aria-label={t('deviceShare.invitation')} placeholder={t('deviceShare.invitation')} value={join} disabled={busy}
          onChange={setJoin} />
        <Button disabled={busy} onClick={reset}>{t('deviceShare.cancel')}</Button>
        <Button disabled={!join.trim()} loading={busy} onClick={() => void run(async () => { await api.join(join.trim()); reset(); })}>
          {t('deviceShare.accept')}
        </Button>
      </div>}
      {(error || failed) && <p role="alert" className="text-12 text-[var(--text-danger)]">{t('deviceShare.unavailable')}</p>}
      {snapshot?.owned.map(share => (
        <div key={share.shareId} className="flex items-center gap-2 text-13">
          <div className="min-w-0 flex-1">
            <div className="truncate">{share.guestSubject ?? share.memberId ?? t('deviceShare.pending')}</div>
            <div className="truncate text-12 text-[var(--text-secondary)]">
              {share.policy && t(`deviceShare.${share.policy.maxPermissionMode}`)} · {share.policy?.directories.join(' · ')}
              {share.running ? t('deviceShare.runningCount', { total: share.running }) : null}
            </div>
          </div>
          <Button size="sm" disabled={busy || !share.policy} onClick={() => {
            reset();
            if (share.policy) setEditor({ kind: 'edit', shareId: share.shareId, policy: share.policy });
          }}>{t('deviceShare.edit')}</Button>
          <Button size="sm" tone="danger" disabled={busy} onClick={() => setRevoke(share)}>{t('deviceShare.revoke')}</Button>
        </div>
      ))}
      {!!snapshot?.received.length && <h4 className="text-13 font-medium">{t('deviceShare.received')}</h4>}
      {snapshot?.received.map(share => <div className="flex justify-between gap-2 text-13" key={share.shareId}>
        <span className="truncate">{share.deviceName}</span>
        <span>{t(share.online ? 'newChat.deviceSwitcher.onlineHint' : 'newChat.deviceSwitcher.offlineHint')}</span>
      </div>)}
      <ConfirmDialog open={!!revoke} onOpenChange={open => { if (!open) setRevoke(undefined); }}
        title={t('deviceShare.revoke')} subject={revoke?.guestSubject ?? revoke?.memberId ?? t('deviceShare.pending')}
        description={t('deviceShare.revokeHint')} confirmText={t('deviceShare.revoke')} confirmVariant="destructive"
        onConfirm={() => { if (revoke) void revokeShare(revoke.shareId); }} />
    </section>
  );
}
