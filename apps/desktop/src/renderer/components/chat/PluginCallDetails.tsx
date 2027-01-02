import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { isWindowShown, subscribeWindowShown } from '@/hooks/useWindowVisible';
import { Button } from '@/components/ui/button';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { parsePluginStoragePart, resolvePluginLibraryStorageKey } from '../../../shared/pluginIdentity';
import type { PluginCallRow } from '../../../shared/pluginCall';
import type { localCallInput } from '../../../shared/pluginCallMessage';

type Props = {
  sessionId: string;
  toolUseId?: string | null;
  input: NonNullable<ReturnType<typeof localCallInput>>;
};

export function candidates(rows: PluginCallRow[], { toolUseId, input }: Props) {
  const id = input.ghost_id;
  const storageId = id?.includes('/') ? resolvePluginLibraryStorageKey(id) : id;
  const compatible = rows.filter((row) => {
    const key = parsePluginStoragePart(row.logicalGhostId);
    return (
      (!input.tool || input.tool === row.toolName) &&
      (!id || id === key?.ghostId || storageId === row.ghostId || storageId === row.logicalGhostId) &&
      (input.namespace === undefined || key?.namespace === input.namespace)
    );
  });
  const exact = toolUseId ? compatible.filter((row) => row.toolUseId === toolUseId) : [];
  if (exact.length) return exact;
  if (!id || !input.tool) return [];
  return compatible.filter((row) => !toolUseId || !row.toolUseId);
}

export function PluginCallDetails(props: Props) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  return <Records key={owner.generation} {...props} />;
}

function Records(props: Props) {
  const { sessionId } = props;
  const { t } = useTranslation();
  const [rows, setRows] = useState<PluginCallRow[]>();
  const [busy, setBusy] = useState('');
  const [revision, refresh] = useState(0);
  const [notice, setNotice] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let epoch = 0;
    let timer: ReturnType<typeof setTimeout>;
    let delay = 1000;
    const load = async () => {
      clearTimeout(timer);
      const request = ++epoch;
      if (!isWindowShown()) return;
      try {
        const list: PluginCallRow[] = [];
        let offset: number | null = 0;
        do {
          const page: { records: PluginCallRow[]; next: number | null } =
            await window.electronAPI.ghosts.callRecords({ sessionId, offset });
          if (request !== epoch || !isWindowShown()) return;
          list.push(...page.records);
          offset = page.next;
        } while (offset !== null);
        setRows(list);
        setFailed(false);
      } catch {
        if (request !== epoch || !isWindowShown()) return;
        setRows(undefined);
        setFailed(true);
      }
      timer = setTimeout(load, delay);
      delay = Math.min(15000, delay * 2);
    };
    void load();
    const unsubscribe = subscribeWindowShown(shown => {
      ++epoch;
      clearTimeout(timer);
      if (shown) {
        delay = 1000;
        void load();
      }
    });
    window.addEventListener('focus', load);
    window.addEventListener('online', load);
    return () => {
      ++epoch;
      clearTimeout(timer);
      unsubscribe();
      window.removeEventListener('focus', load);
      window.removeEventListener('online', load);
    };
  }, [sessionId, revision]);
  const stop = async (callId: string) => {
    if (busy) return;
    setBusy(callId);
    try {
      const { status } = await window.electronAPI.ghosts.stopDelivery({ sessionId, callId });
      setNotice(
        status === 'delivery_failed' || status === 'delivery_stopped' ? '' : t('pluginCalls.started'),
      );
    } catch {
      setNotice(t('pluginCalls.error'));
    } finally {
      setBusy('');
      refresh((x) => x + 1);
    }
  };
  const matches = candidates(rows ?? [], props);
  return (
    <div className="my-2 space-y-2 text-sm" aria-live="polite">
      {failed ? t('pluginCalls.error') : rows && !matches.length ? t('pluginCalls.empty') : null}
      {notice}
      {matches.length > 1 || (matches.length && (!props.input.ghost_id || !props.input.tool))
        ? t('pluginCalls.choose')
        : null}
      {matches.map((row) => (
        <div key={row.callId} className="space-y-1 rounded-lg border p-3 break-all">
          <strong>
            {row.pluginName} · {row.toolName}
          </strong>
          <div className="text-xs text-muted-foreground">
            {row.ghostId} · {new Date(row.createdAt).toLocaleString()} · {row.callId}
          </div>
          <div>
            {t(
              'pluginCalls.' +
                (row.errorCode === 'HOST_RESTARTED' && row.status === 'delivery_failed'
                  ? 'restart'
                  : row.status === 'dispatching'
                    ? 'sent_receipt_unknown'
                    : row.status),
            )}
          </div>
          {row.acceptedAt !== null && row.status !== 'accepted' && <div>{t('pluginCalls.evidence')}</div>}
          {row.dispatchedAt !== null && row.acceptedAt === null && row.status !== 'delivery_failed' && (
            <div>{t('pluginCalls.warning')}</div>
          )}
          {row.executionId && (
            <div>
              <code>{row.executionId}</code>{' '}
              <Button
                variant="secondary"
                size="sm"
                onClick={() =>
                  navigator.clipboard
                    .writeText(row.executionId!)
                    .catch(() => setNotice(t('pluginCalls.error')))
                }
              >
                {t('pluginCalls.copy')}
              </Button>
            </div>
          )}
          {row.status === 'waiting_delivery' && (
            <Button variant="secondary" size="sm" disabled={!!busy} onClick={() => void stop(row.callId)}>
              {t('pluginCalls.stop')}
            </Button>
          )}
        </div>
      ))}
    </div>
  );
}

export function PluginCardCallDetails(props: Props) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-sm">{t("chat.ghostCall.verb")} · {props.input.tool}</summary>
      {open && <PluginCallDetails {...props} />}
    </details>
  );
}
