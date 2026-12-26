import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import appI18n from 'i18next';

import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { FormField } from '@/components/ui/form-field';
import { Input, Textarea } from '@/components/ui/input';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import {
  SSH_ACCESS_MAX_MANUAL_KEYS,
  deviceAliasSlug,
  type SshAccessDeviceRow,
  type SshAccessLocalState,
  type SshAccessManualKeyRow,
  type SshAccessSessionCleanup,
} from '../../../shared/sshAccess';

export const SSHD_INSTALL_COMMAND = 'sudo apt install -y openssh-server && sudo systemctl enable --now ssh';
const ADD_KEY_ERRORS = new Set(['INVALID_PARAMS', 'ALREADY_EXISTS', 'PRECONDITION_FAILED']);
const LONG_RESULT_TOAST_MS = 5000;

type Translate = (key: string, values?: Record<string, unknown>) => string;

function usualAlias(name: string | undefined, deviceId: string | undefined): string | null {
  const slug = deviceAliasSlug(name ?? '');
  if (slug) return `cindy-${slug}`;
  const token = (deviceId ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return token.length >= 8 ? `cindy-${token.slice(0, 8)}` : null;
}

export function shortFingerprint(fingerprint: string): string {
  const body = fingerprint.replace(/^SHA256:/, '');
  return body.length > 10 ? `SHA256:${body.slice(0, 4)}…${body.slice(-4)}` : fingerprint;
}

export function formatWhen(ms: number, t: Translate): string {
  if (!ms) return '';
  const date = new Date(ms);
  const time = date.toLocaleTimeString(appI18n.language, { hour: '2-digit', minute: '2-digit' });
  return date.toDateString() === new Date().toDateString()
    ? t('settings.remoteControl.sshAccess.todayAt', { time })
    : date.toLocaleDateString(appI18n.language, { month: 'short', day: 'numeric' });
}

export const MAC_REMOTE_LOGIN_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preferences.sharing?Services_RemoteLogin';

export async function copyText(text: string, t: (key: string) => string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(t('settings.remoteControl.sshAccess.copied'));
  } catch {
    toast.error(t('settings.remoteControl.sshAccess.copyFailed'));
  }
}

function showAllSessionsEnded(cleanup: SshAccessSessionCleanup, t: Translate): void {
  if (!cleanup.supported) toast.warning(t('settings.remoteControl.sshAccess.sessionsUnsupported'));
  else toast.success(t('settings.remoteControl.sshAccess.sessionsEnded', { count: cleanup.terminated }));
}

function showDeviceRemoved(name: string, sessions: SshAccessSessionCleanup | null, t: Translate): void {
  if (sessions && !sessions.supported) {
    toast.success(t('settings.remoteControl.sshAccess.deviceRemovedSessionsKept', { name }), { duration: LONG_RESULT_TOAST_MS });
  } else if (sessions && sessions.unmapped > 0) {
    toast.warning(t('settings.remoteControl.sshAccess.deviceRemovedSessionsLeft', {
      name,
      count: sessions.terminated,
      unmapped: sessions.unmapped,
    }));
  } else if (sessions && sessions.terminated > 0) {
    toast.success(
      t('settings.remoteControl.sshAccess.deviceRemovedSessionsEnded', { name, count: sessions.terminated }),
      { duration: LONG_RESULT_TOAST_MS },
    );
  } else {
    toast.success(t('settings.remoteControl.sshAccess.deviceRemoved', { name }));
  }
}

function AddKeyDialog({ open, onOpenChange, onAdd }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdd: (publicKey: string, note: string) => Promise<string | null>;
}) {
  const { t } = useTranslation();
  const [key, setKey] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const keyRef = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    if (!open) return;
    setKey('');
    setNote('');
    setError(null);
  }, [open]);
  const submit = async () => {
    if (!key.trim() || saving) return;
    setSaving(true);
    setError(null);
    try {
      const failure = await onAdd(key, note);
      if (failure) setError(failure);
      else onOpenChange(false);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!saving) onOpenChange(next); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          onPointerDownOutside={(event) => event.preventDefault()}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            keyRef.current?.focus();
          }}
          className="modal-panel fixed left-1/2 top-1/2 z-modal flex w-[min(460px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col gap-4 p-4"
          style={{ WebkitAppRegion: 'no-drag' } as CSSProperties}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 flex-col gap-1">
              <Dialog.Title className="text-lg font-medium text-[var(--confirm-title)]">
                {t('settings.remoteControl.sshAccess.addKeyDialog.heading')}
              </Dialog.Title>
              <Dialog.Description className="text-13 leading-[1.5] text-[var(--confirm-desc)]">
                {t('settings.remoteControl.sshAccess.addKeyDialog.body')}
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <Button
                data-settings-search-action="Close the add public key dialog"
                variant="secondary"
                tone="quiet"
                size="md"
                type="button"
                disabled={saving}
                aria-label={t('common.dismiss')}
                className="w-8 shrink-0 px-0"
              >
                <X size={16} aria-hidden />
              </Button>
            </Dialog.Close>
          </div>
          <FormField label={t('settings.remoteControl.sshAccess.addKeyDialog.keyField')} error={error}>
            {(control) => (
              <Textarea
                {...control}
                data-settings-search-action="Paste the ssh-ed25519 public key to allow"
                textareaRef={keyRef}
                value={key}
                onChange={(value) => { setKey(value); setError(null); }}
                rows={3}
                spellCheck={false}
                autoComplete="off"
                placeholder="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA…"
                className="resize-none break-all font-mono text-12"
              />
            )}
          </FormField>
          <FormField label={t('settings.remoteControl.sshAccess.addKeyDialog.noteField')}>
            {(control) => (
              <Input
                {...control}
                data-settings-search-action="Name the public key being added"
                value={note}
                onChange={setNote}
                maxLength={64}
                placeholder={t('settings.remoteControl.sshAccess.addKeyDialog.notePlaceholder')}
              />
            )}
          </FormField>
          <div className="flex flex-wrap justify-end gap-2.5">
            <Button
              data-settings-search-action="Cancel adding a public key"
              variant="secondary"
              size="lg"
              type="button"
              disabled={saving}
              onClick={() => onOpenChange(false)}
            >
              {t('commonUi.confirmDialog.cancel')}
            </Button>
            <Button
              data-settings-search-action="Add the pasted public key to SSH access"
              variant="primary"
              size="lg"
              type="button"
              loading={saving}
              disabled={!key.trim() || saving}
              onClick={() => void submit()}
            >
              {t('settings.remoteControl.sshAccess.addKeyDialog.submit')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export interface SshAccessController {
  state: SshAccessLocalState;
  busy: boolean;
  alias: string | null;
  deviceName(row: SshAccessDeviceRow): string;
  setEnabled(next: boolean): void;
  restoreDefault(): void;
  removeKey(row: SshAccessManualKeyRow): void;
  askRemoveDevice(row: SshAccessDeviceRow): void;
  askEndSessions(): void;
  openAddKey(): void;
  dialogs: ReactNode;
}

export function useSshAccess({ selfName, selfDeviceId, deviceNames, onKeyAdded }: {
  selfName?: string;
  selfDeviceId?: string;
  deviceNames?: ReadonlyMap<string, string>;
  onKeyAdded?: () => void;
}): SshAccessController | null {
  const { t } = useTranslation();
  const api = window.electronAPI?.sshAccess;
  const [state, setState] = useState<SshAccessLocalState | null>(null);
  const [busy, setBusy] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<SshAccessDeviceRow | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [endOpen, setEndOpen] = useState(false);
  const busyRef = useRef(false);
  const readVersion = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    const api = window.electronAPI?.sshAccess;
    if (!api) return;
    let reading = false;
    let again = false;
    const read = () => {
      if (reading) { again = true; return; }
      reading = true;
      const version = ++readVersion.current;
      void api.read()
        .then((next) => { if (mounted.current && version === readVersion.current) setState(next); })
        .catch(() => undefined)
        .finally(() => {
          reading = false;
          if (again && mounted.current) { again = false; read(); }
        });
    };
    read();
    const off = api.onChanged(read);
    return () => { mounted.current = false; readVersion.current++; off(); };
  }, []);

  const readBack = useCallback(async () => {
    if (!mounted.current || !window.electronAPI?.hostClientMode || !api) return;
    const version = ++readVersion.current;
    const latest = await api.read().catch(() => null);
    if (latest && mounted.current && version === readVersion.current) setState(latest);
  }, [api]);

  const run = useCallback(async <T,>(
    operation: () => Promise<T>,
    apply: (result: T) => SshAccessLocalState,
    failure: string,
  ): Promise<T | null> => {
    if (busyRef.current) return null;
    busyRef.current = true;
    setBusy(true);
    try {
      const result = await operation();
      if (mounted.current) setState(apply(result));
      return result;
    } catch {
      toast.error(failure);
      return null;
    } finally {
      await readBack();
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  }, [readBack]);

  if (!api || !state?.supported) return null;
  const deviceName = (row: SshAccessDeviceRow) => row.deviceName ?? deviceNames?.get(row.deviceId)
    ?? t('settings.remoteControl.sshAccess.unknownDevice');
  const endsDeviceSessions = state.endsDeviceSessions;
  const toggleFailed = t('settings.remoteControl.sshAccess.toggleFailed');

  const addKey = async (publicKey: string, note: string): Promise<string | null> => {
    if (busyRef.current) return null;
    busyRef.current = true;
    setBusy(true);
    try {
      const result = await api.addKey(publicKey, note.trim() || undefined);
      if (mounted.current) {
        setState(result.state);
        onKeyAdded?.();
      }
      toast.success(t('settings.remoteControl.sshAccess.addedKey'));
      return null;
    } catch (error) {
      const code = extractIpcError(error)?.code;
      if (code === 'SSH_ACCESS_KEY_LIMIT') {
        return t('settings.remoteControl.sshAccess.addKeyErrors.SSH_ACCESS_KEY_LIMIT', { max: SSH_ACCESS_MAX_MANUAL_KEYS });
      }
      return t(`settings.remoteControl.sshAccess.addKeyErrors.${code && ADD_KEY_ERRORS.has(code) ? code : 'INTERNAL'}`);
    } finally {
      await readBack();
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  return {
    state,
    busy,
    alias: usualAlias(selfName, selfDeviceId),
    deviceName,
    setEnabled: (next) => void run(() => api.setEnabled(next), (result) => result, toggleFailed),
    restoreDefault: () => void run(() => api.restoreDefault(), (next) => next, toggleFailed),
    removeKey: (row) => void run(() => api.removeKey(row.fingerprint), (next) => {
      toast.success(t('settings.remoteControl.sshAccess.removedKey'));
      return next;
    }, t('settings.remoteControl.sshAccess.removeKeyFailed')),
    askRemoveDevice: setRemoveTarget,
    askEndSessions: () => setEndOpen(true),
    openAddKey: () => setAddOpen(true),
    dialogs: (
      <>
        <ConfirmDialog
          open={removeTarget !== null}
          onOpenChange={(open) => { if (!open && !busyRef.current) setRemoveTarget(null); }}
          title={t('settings.remoteControl.sshAccess.removeDeviceConfirm.heading', { name: removeTarget ? deviceName(removeTarget) : '' })}
          description={t(
            endsDeviceSessions
              ? 'settings.remoteControl.sshAccess.removeDeviceConfirm.body'
              : 'settings.remoteControl.sshAccess.removeDeviceConfirm.bodyKeepsSessions',
            { name: removeTarget ? deviceName(removeTarget) : '' },
          )}
          confirmText={t('settings.remoteControl.revokeConfirm.confirm')}
          confirmVariant="destructive"
          loading={busy && removeTarget !== null}
          onConfirm={() => {
            const target = removeTarget;
            if (!target) return;
            const name = deviceName(target);
            void run(() => api.removeDevice(target.deviceId), (result) => {
              if (result.pending) toast.error(t('settings.remoteControl.toast.databasePending'));
              else showDeviceRemoved(name, result.sessions, t);
              return result.state;
            }, t('settings.remoteControl.sshAccess.removeDeviceFailed', { name }))
              .finally(() => { if (mounted.current) setRemoveTarget(null); });
          }}
        />
        <ConfirmDialog
          open={endOpen}
          onOpenChange={(open) => { if (!open && !busyRef.current) setEndOpen(false); }}
          title={t('settings.remoteControl.sshAccess.endSessionsConfirm.heading')}
          description={t('settings.remoteControl.sshAccess.endSessionsConfirm.body')}
          confirmText={t('settings.remoteControl.sshAccess.endSessionsConfirm.action')}
          confirmVariant="destructive"
          loading={busy && endOpen}
          onConfirm={() => {
            void run(() => api.endAllSessions(), (result) => {
              showAllSessionsEnded(result.sessions, t);
              return result.state;
            }, t('settings.remoteControl.sshAccess.endSessionsFailed'))
              .finally(() => { if (mounted.current) setEndOpen(false); });
          }}
        />
        <AddKeyDialog open={addOpen} onOpenChange={setAddOpen} onAdd={addKey} />
      </>
    ),
  };
}
