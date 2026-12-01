import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { REMOTE_RESOURCE_GET_CHANNEL, REMOTE_RESOURCE_INVOKE_CHANNEL, REMOTE_RESOURCE_PROTOCOL_VERSION, type RemoteResource } from '@cindy/device-link';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { extractIpcError, extractRemoteOptionalReadMiss } from '@/utils/ipcError';

type PiKernelState = {
  currentVersion: string | null;
  restartRequired: boolean;
  error?: 'selection-invalid';
  official?: { release?: { version?: string } | null; error?: boolean };
  upstream?: { release?: { version?: string } | null; error?: boolean };
  operation: { phase?: string } | null;
};

const piKernelRef = { collectionId: 'pi-kernel', kind: 'pi-kernel', id: 'host' };
const client = (locale: string) => ({ protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['status', 'form'], locale });

function stateFromResource(resource: RemoteResource | null): PiKernelState | null {
  const block = resource?.blocks?.find((item) => item.id === 'state');
  const state = block?.data as { state?: unknown } | undefined;
  const value = state?.state as Partial<PiKernelState> | undefined;
  if (!value || typeof value !== 'object') return null;
  return {
    currentVersion: typeof value.currentVersion === 'string' ? value.currentVersion : null,
    restartRequired: value.restartRequired === true,
    error: value.error === 'selection-invalid' ? value.error : undefined,
    official: value.official && typeof value.official === 'object' ? value.official as PiKernelState['official'] : undefined,
    upstream: value.upstream && typeof value.upstream === 'object' ? value.upstream as PiKernelState['upstream'] : undefined,
    operation: value.operation && typeof value.operation === 'object' ? { phase: typeof value.operation.phase === 'string' ? value.operation.phase : undefined } : null,
  };
}

/** Pi version management for a cloud Host, using the same remote-resource contract as mobile. */
export function RemotePiKernelCard({ deviceId }: { deviceId: string }) {
  const { t, i18n } = useTranslation();
  const [resource, setResource] = useState<RemoteResource | null>(null);
  const [version, setVersion] = useState('');
  const [source, setSource] = useState('official');
  const [reading, setReading] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [readVersion, setReadVersion] = useState(0);
  const state = stateFromResource(resource);
  useEffect(() => {
    let active = true;
    const read = async () => {
      setReading(true);
      setError(false);
      try {
        const next = await window.electronAPI.deviceLink.invoke(deviceId, REMOTE_RESOURCE_GET_CHANNEL, [
          { client: client(i18n.language), ref: piKernelRef },
        ]);
        if (active) setResource(next as RemoteResource);
      } catch (error) {
        if (!active) return;
        const code = extractIpcError(error)?.code;
        // This fixed reference is absent on older Hosts. Keep transport and permission errors visible.
        if (code === 'NOT_FOUND' || code === 'UNSUPPORTED_CAPABILITY'
          || extractRemoteOptionalReadMiss(error, REMOTE_RESOURCE_GET_CHANNEL)) {
          setResource(null);
        } else {
          setError(true);
        }
      } finally {
        if (active) setReading(false);
      }
    };
    void read();
    return () => { active = false; };
  }, [deviceId, i18n.language, readVersion]);
  const invoke = async (actionId: string, input?: Record<string, unknown>) => {
    if (pending) return;
    setPending(actionId);
    setError(false);
    try {
      await window.electronAPI.deviceLink.invoke(deviceId, REMOTE_RESOURCE_INVOKE_CHANNEL, [{
        client: client(i18n.language),
        collectionId: piKernelRef.collectionId,
        resourceRef: piKernelRef,
        actionId,
        ...(input ? { input } : {}),
      }]);
      // The mounted read effect owns follow-up reads. An action may finish after the Host sleeps.
      setReadVersion((previous) => previous + 1);
    } catch { setError(true); }
    finally { setPending(null); }
  };
  if (!state && !error) return null;
  const busy = reading || pending === 'install';
  const operationBusy = !!state?.operation;
  const chooseSource = (next: string) => {
    setSource(next);
    const checked = next === 'official' ? state?.official?.release?.version : state?.upstream?.release?.version;
    if (checked) setVersion(checked);
  };
  return (
    <section className="mt-3 flex flex-col gap-3 rounded-lg border border-[var(--border-default)] p-3" aria-label={t('cloudSettings.piKernel.title')}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-13 font-medium text-[var(--text-primary)]">{t('cloudSettings.piKernel.title')}</h3>
          <p className="mt-0.5 text-11 leading-[1.5] text-[var(--text-tertiary)]">
            {state?.currentVersion ? t('cloudSettings.piKernel.current', { version: state.currentVersion }) : t('cloudSettings.piKernel.notInstalled')}
            {state?.restartRequired ? ` · ${t('cloudSettings.piKernel.restartRequired')}` : ''}
          </p>
          {state?.error ? <p role="alert" className="mt-1 text-11 text-[var(--error-fg)]">{t('cloudSettings.piKernel.selectionInvalid')}</p> : null}
        </div>
        <Button compact variant="secondary" disabled={busy} loading={reading || pending === 'check'} onClick={() => void invoke('check')}>
          {t('cloudSettings.piKernel.refresh')}
        </Button>
      </div>
      <div className="flex flex-wrap gap-2 text-11 text-[var(--text-tertiary)]">
        <span>{t('cloudSettings.piKernel.official')}: {state?.official?.release?.version ?? '—'}</span>
        <span>{t('cloudSettings.piKernel.upstream')}: {state?.upstream?.release?.version ?? '—'}</span>
      </div>
      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end">
        <Select label={t('cloudSettings.piKernel.source')} value={source} width="full" disabled={busy || operationBusy} onValueChange={chooseSource} options={[{ value: 'official', label: t('cloudSettings.piKernel.official') }, { value: 'upstream', label: t('cloudSettings.piKernel.upstream') }]} />
        <label className="flex min-w-0 flex-col gap-1 text-11 text-[var(--text-secondary)]">
          {t('cloudSettings.piKernel.version')}
          <Input aria-label={t('cloudSettings.piKernel.version')} value={version} placeholder={t('cloudSettings.piKernel.versionPlaceholder')} disabled={busy || operationBusy} onChange={setVersion} />
        </label>
        <Button disabled={busy || operationBusy || !/^\d+\.\d+\.\d+$/.test(version)} loading={pending === 'install'} onClick={() => void invoke('install', { source, version })}>
          {t('cloudSettings.piKernel.install')}
        </Button>
      </div>
      {error ? <p role="alert" className="text-11 text-[var(--error-fg)]">{t('cloudSettings.piKernel.error')}</p> : null}
    </section>
  );
}
