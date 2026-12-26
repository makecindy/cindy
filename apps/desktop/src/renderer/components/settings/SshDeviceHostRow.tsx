import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

import { Button } from '@/components/ui/button';
import { toast } from '@/lib/toast';
import type { SshDeviceHostView } from '../../../shared/sshAccess';
import { SshCommandCopyButton } from './RemoteSection';

let sshHostsCacheByApi = new WeakMap<
  object,
  { owner: DataOwnerGeneration; hosts: ReadonlyMap<string, SshDeviceHostView> }
>();
subscribeDataOwnerGeneration(() => {
  sshHostsCacheByApi = new WeakMap();
});

function readCachedSshHosts(api: object | undefined): ReadonlyMap<string, SshDeviceHostView> | null {
  if (!api) return null;
  const cached = sshHostsCacheByApi.get(api);
  return cached && isDataOwnerGenerationCurrent(cached.owner) ? cached.hosts : null;
}

export function useSshDeviceHosts(enabled: boolean): {
  hosts: ReadonlyMap<string, SshDeviceHostView>;
  restore: (deviceId: string) => Promise<void>;
} {
  const owner = useSyncExternalStore(
    subscribeDataOwnerGeneration,
    getDataOwnerGeneration,
    getDataOwnerGeneration,
  );
  const [hosts, setHosts] = useState<ReadonlyMap<string, SshDeviceHostView>>(() => {
    const api = typeof window !== 'undefined' ? window.electronAPI?.sshDeviceHosts : undefined;
    return readCachedSshHosts(api) ?? new Map();
  });
  useEffect(() => {
    const api = window.electronAPI?.sshDeviceHosts;
    const cached = readCachedSshHosts(api);
    if (!enabled || !api) {
      if (!cached) setHosts(new Map());
      return;
    }
    setHosts(cached ?? new Map());
    let disposed = false;
    let reading = false;
    let again = false;
    const read = () => {
      if (reading) { again = true; return; }
      reading = true;
      void api.read()
        .then((rows) => {
          if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
          const next = new Map(rows.map((row) => [row.deviceId, row]));
          sshHostsCacheByApi.set(api, { owner, hosts: next });
          setHosts(next);
        })
        .catch(() => undefined)
        .finally(() => {
          reading = false;
          if (again && !disposed) { again = false; read(); }
        });
    };
    read();
    const off = api.onChanged(read);
    return () => { disposed = true; off(); };
  }, [enabled, owner]);
  const restore = useCallback(async (deviceId: string) => {
    const api = enabled ? window.electronAPI?.sshDeviceHosts : undefined;
    if (!api) return;
    const ownerAtStart = getDataOwnerGeneration();
    const rows = await api.restore(deviceId);
    if (!isDataOwnerGenerationCurrent(ownerAtStart)) return;
    const next = new Map(rows.map((row) => [row.deviceId, row]));
    sshHostsCacheByApi.set(api, { owner: ownerAtStart, hosts: next });
    setHosts(next);
  }, [enabled]);
  return { hosts, restore };
}

const BLOCKED_NOTES: Record<NonNullable<SshDeviceHostView['blocked']>, string> = {
  SSHD_UNREACHABLE: 'settings.remoteControl.sshAccess.device.unavailable.blocked.SSHD_UNREACHABLE',
  REMOTE_LOGIN_OFF: 'settings.remoteControl.sshAccess.device.unavailable.blocked.REMOTE_LOGIN_OFF',
  AUTHORIZED_KEYS_UNSUPPORTED: 'settings.remoteControl.sshAccess.device.unavailable.blocked.AUTHORIZED_KEYS_UNSUPPORTED',
  PLATFORM_UNSUPPORTED: 'settings.remoteControl.sshAccess.device.unavailable.blocked.PLATFORM_UNSUPPORTED',
  UNKNOWN: 'settings.remoteControl.sshAccess.device.unavailable.blocked.UNKNOWN',
};

function unavailableText(view: SshDeviceHostView, t: (key: string) => string): string {
  if (view.reason !== 'blocked') return t(`settings.remoteControl.sshAccess.device.unavailable.${view.reason ?? 'off'}`);
  const blocked = view.blocked && Object.hasOwn(BLOCKED_NOTES, view.blocked) ? view.blocked : 'UNKNOWN';
  return t(BLOCKED_NOTES[blocked]);
}

export function sshHostStateText(view: SshDeviceHostView, t: (key: string) => string): string | null {
  switch (view.state) {
    case 'unavailable': return unavailableText(view, t);
    case 'user-deleted': return t('settings.remoteControl.sshAccess.device.userDeleted');
    case 'needs-update': return t('settings.remoteControl.sshAccess.device.needsUpdate');
    case 'control-off': return t('settings.remoteControl.sshAccess.device.controlOff');
    case 'error': return t('settings.remoteControl.sshAccess.device.refused');
    case 'pending': return t('settings.remoteControl.sshAccess.device.pending');
    default: return null;
  }
}

export function SshDeviceHostRow({ view, name, onRestore }: {
  view: SshDeviceHostView;
  name: string;
  onRestore: (deviceId: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const command = view.alias ? `ssh ${view.alias}` : null;
  const usable = view.state === 'ready' && view.hostId !== null;
  const note = sshHostStateText(view, t);

  const restore = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onRestore(view.deviceId);
    } catch {
      toast.error(t('settings.remoteControl.sshAccess.device.restoreFailed', { name }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {command && view.hostId !== null && (
          <code
            // design: intrinsic-geometry — 行内代码，与 Markdown 行内代码同为 6px（DESIGN.md §5 内容排版）
            className={`min-w-0 select-text break-all rounded-[6px] bg-[var(--surface-chip)] px-2 py-1 font-mono text-11 ${usable ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)]'}`}
          >
            {command}
          </code>
        )}
        {command && view.hostId !== null && <SshCommandCopyButton command={command} />}
        {view.state === 'user-deleted' && (
          <Button
            data-settings-search-action="Add this device back to the SSH host list"
            variant="secondary"
            size="sm"
            compact
            type="button"
            loading={busy}
            disabled={busy}
            onClick={() => void restore()}
          >
            {t('settings.remoteControl.sshAccess.device.restore')}
          </Button>
        )}
      </div>
      {note && <span className="text-11 text-[var(--text-tertiary)]">{note}</span>}
    </div>
  );
}
