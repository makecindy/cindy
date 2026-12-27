import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { errorCode, useBlockRetry } from './blockRetry';
import { SETTLE_DELAYS_MS, useSettleUnknown } from './useSettleUnknown';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import type { ManagementItem, ManagementResult } from '../../../shared/settingsManagement';
import type { CloudSettingsClient } from './client';
import { toast } from '@/lib/toast';
import { CLOUD_PROVIDER_SETUP_ITEM } from '../../../shared/cloudProviderSettings';
type Operation = Extract<ManagementResult, { kind: 'operation' }>;
type Action = ManagementItem['actions'][number];
type Unknown = {
  operationId: string;
  client: CloudSettingsClient;
  itemId?: string;
  intent?: Action['intent'];
  until?: number;
};
const activeOperation = (op?: Operation) => !!op && ['running', 'waiting'].includes(op.phase);
export const supportedActions = (item: ManagementItem) =>
  item.actions.filter(
    (a) => ['authorize', 'disconnect'].includes(a.intent) && a.fields.length === 0,
  );
export const supportedBotActions = (item: ManagementItem) =>
  item.actions.filter((action) =>
    ['authorize', 'connect', 'reconnect', 'disconnect'].includes(action.intent),
  );

export interface CloudAuthorizationProps {
  client: CloudSettingsClient;
  online: boolean;
  active: boolean;
  name: string;
  trial?: boolean;
  refresh?: number;
  pageFailed?: boolean;
}
export function useCloudAuthorization(
  { client, online, active, name, trial = false, refresh = 0, pageFailed = false }: CloudAuthorizationProps,
  section: 'providers' | 'bots',
  { all = false }: { all?: boolean } = {},
) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const [items, setItems] = useState<ManagementItem[]>([]);
  const [selected, setSelected] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [readCode, setReadCode] = useState<string>();
  const [readFailures, setReadFailures] = useState(0);
  const [operation, setOperation] = useState<Operation>();
  const [operationItem, setOperationItem] = useState<string>();
  const operationItemRef = useRef<string | undefined>(undefined);
  operationItemRef.current = operationItem;
  const [callback, setCallback] = useState('');
  const [requesting, setRequesting] = useState(false);
  const scope = useRef({ client, online });
  scope.current = { client, online };
  const alive = useRef(true);
  const pending = useRef(false);
  const sequence = useRef(0);
  const operationVersion = useRef(0);
  const opened = useRef(new Set<string>());
  const operationRef = useRef(operation);
  operationRef.current = operation;
  const settled = useRef(new Map<string, (phase: Operation['phase']) => void>());
  const itemsRef = useRef<ManagementItem[]>([]);
  const report = (phase: Operation['phase'], operationId: string, itemId?: string) => {
    if (section !== 'providers' || settled.current.has(operationId)) return;
    const name = itemsRef.current.find((item) => item.id === itemId)?.label ?? '';
    if (phase === 'succeeded') toast.success(t('settings.providers.wizard.authorizedToast', { name }));
    else if (phase === 'failed' || phase === 'expired')
      toast.error(t('settings.providers.wizard.authorizeFailed', { name }));
  };
  const finish = (op: Operation) => {
    if (activeOperation(op)) return;
    const resolve = settled.current.get(op.operationId);
    settled.current.delete(op.operationId);
    resolve?.(op.phase);
  };
  const finishUnknown = (operationId: string, warn: boolean) => {
    if (!settled.current.has(operationId)) return;
    if (warn && alive.current && scope.current.client === client) {
      toast.warning(t('settings.ghosts.remote.unknown'));
    }
    finish({ kind: 'operation', operationId, phase: 'unknown' });
  };
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      sequence.current++;
      operationRef.current = undefined;
      setOperation(undefined);
      setOperationItem(undefined);
      for (const resolve of settled.current.values()) resolve('unknown');
      settled.current.clear();
    };
  }, [client]);
  const current = () => alive.current && scope.current.client === client && scope.current.online;
  const accept = (result: ManagementResult, id: string, warnUnknown = true) => {
    if (result.kind !== 'operation' || result.operationId !== id) throw new Error('SCOPE_CHANGED');
    if (current()) {
      const ended = !activeOperation(result) && result.phase !== 'unknown';
      if (ended && operationRef.current?.operationId === id && operationRef.current.phase !== result.phase)
        report(result.phase, id, operationItemRef.current);
      operationRef.current = result;
      setOperation(result);
    }
    if (result.phase === 'unknown') finishUnknown(id, warnUnknown);
    else finish(result);
    return result;
  };
  const listAll = async (seq: number): Promise<ManagementItem[] | undefined> => {
    const values: ManagementItem[] = [];
    let offset = 0;
    for (let page = 0; page < 128; page++) {
      const result = await client.manage!({ operation: 'list', section, offset });
      if (!current() || sequence.current !== seq) return;
      if (result.kind !== 'page' || result.section !== section || (result.offset ?? 0) !== offset)
        throw new Error('INVALID_PAGE');
      values.push(...result.items);
      if (result.nextOffset === undefined) {
        const visible =
          section === 'bots' || all
            ? values
            : values.filter((item) => supportedActions(item).length);
        if (new Set(visible.map((item) => item.id)).size !== visible.length)
          throw new Error('INVALID_PAGE');
        setItems(visible);
        setSelected((old) => (visible.some((item) => item.id === old) ? old : visible[0]?.id));
        return visible;
      }
      if (result.nextOffset <= offset) throw new Error('INVALID_PAGE');
      offset = result.nextOffset;
    }
    throw new Error('TOO_MANY_PAGES');
  };
  const load = async (): Promise<ManagementItem[] | undefined> => {
    if (!current() || !client.manage) return;
    const seq = ++sequence.current;
    setLoading(true);
    try {
      const visible = await listAll(seq);
      if (visible) setFailure(undefined);
      return visible;
    } catch (error) {
      if (current() && sequence.current === seq) {
        setFailure('readFailed');
        setReadCode(errorCode(error));
        setReadFailures((count) => count + 1);
      }
    } finally {
      if (current() && sequence.current === seq) setLoading(false);
    }
  };
  const viaList = useRef(false);
  const unknown = useSettleUnknown<Unknown>({
    delays: SETTLE_DELAYS_MS.authorization,
    until: (pending) => pending.until,
    check: async (pending) => {
      if (!current()) throw new Error('SCOPE_CHANGED');
      try {
        const result = await client.manage!({
          operation: 'status',
          operationId: pending.operationId,
        });
        if (result.kind === 'operation' && result.operationId === pending.operationId) {
          viaList.current = false;
          accept(result, pending.operationId);
          return 'done';
        }
      } catch {
      }
      const listSeq = ++sequence.current;
      try {
        const listed = await listAll(listSeq);
        const item = listed?.find((entry) => entry.id === pending.itemId);
        if (!item) throw new Error('UNREADABLE');
        viaList.current = true;
        const took =
          pending.intent === 'disconnect' ? item.status !== 'connected' : item.status === 'connected';
        if (took) return 'done';
        return pending.until !== undefined && Date.now() < pending.until ? 'pending' : 'notDone';
      } finally {
        if (current() && sequence.current === listSeq) setLoading(false);
      }
    },
    onSettled: (verdict, pending) => {
      if (!current() || operationRef.current?.operationId !== pending.operationId) {
        if (pending.client === scope.current.client) {
          finishUnknown(pending.operationId, !scope.current.online);
        }
        return;
      }
      if (viaList.current && pending.itemId === CLOUD_PROVIDER_SETUP_ITEM) {
        operationRef.current = undefined;
        setOperation(undefined);
        finishUnknown(pending.operationId, true);
        return;
      }
      if (verdict === 'done' && !viaList.current) {
        if (!activeOperation(operationRef.current)) void load();
        return;
      }
      const phase = verdict === 'done' ? 'succeeded' : 'failed';
      operationRef.current = undefined;
      setOperation(undefined);
      report(phase, pending.operationId, pending.itemId);
      if (verdict === 'notDone' && section === 'bots') setFailure('authNotDone');
      finish({ kind: 'operation', operationId: pending.operationId, phase });
    },
    onUnreadable: (pending) => {
      if (pending.client !== scope.current.client) return;
      if (!settled.current.has(pending.operationId)) return;
      unknown.stop();
      if (operationRef.current?.operationId === pending.operationId) {
        operationRef.current = undefined;
        setOperation(undefined);
      }
      finishUnknown(pending.operationId, true);
    },
  });
  const settle = (pending: Omit<Unknown, 'client'>) => {
    const op = { kind: 'operation', operationId: pending.operationId, phase: 'unknown' } as const;
    operationRef.current = op;
    setOperation(op);
    void unknown.start({ ...pending, client });
  };
  useEffect(() => () => unknown.stop(), [client]);
  useEffect(() => {
    if (active && online && !activeOperation(operationRef.current)) void load();
  }, [client, online, active, refresh]);
  const wasOnline = useRef(online);
  useEffect(() => {
    const reconnected = !wasOnline.current && online;
    wasOnline.current = online;
    if (reconnected && section === 'providers' && unknown.state === 'unreadable') {
      void unknown.reload();
    }
  }, [online, section, unknown.state, unknown.reload]);
  useEffect(() => {
    if (!online) {
      sequence.current++;
      setCallback('');
    }
  }, [online]);
  useEffect(() => {
    setCallback('');
  }, [selected, operation?.operationId, operation?.phase]);
  const run = async (
    item: ManagementItem,
    action: Action,
    values: Record<string, string> = {},
    options: { confirmed?: boolean; settled?(phase: Operation['phase']): void } = {},
  ) => {
    if (
      !current() ||
      pending.current ||
      activeOperation(operationRef.current) ||
      unknown.state ||
      !client.manage
    )
      return options.settled?.('cancelled');
    if (action.expiresAt <= Date.now()) {
      if (section === 'providers' && !options.settled)
        toast.error(t('settings.providers.wizard.authorizeFailed', { name: item.label }));
      else if (section === 'bots') setFailure('authExpired');
      void load();
      return options.settled?.('expired');
    }
    pending.current = true;
    setRequesting(true);
    try {
      if (
        action.intent === 'disconnect' &&
        !options.confirmed &&
        !(await confirm({
          title: t('settings.providers.button.disconnect'),
          description: t('cloudSettings.authDisconnect', { name, provider: item.label }),
          confirmText: t('settings.providers.button.disconnect'),
        }))
      )
        return options.settled?.('cancelled');
      if (!current()) return options.settled?.('cancelled');
      const operationId = crypto.randomUUID();
      operationVersion.current++;
      setOperationItem(item.id);
      operationRef.current = { kind: 'operation', operationId, phase: 'running' };
      setOperation(operationRef.current);
      setFailure(undefined);
      if (options.settled) settled.current.set(operationId, options.settled);
      try {
        const next = accept(
          await client.manage({ operation: 'run', actionId: action.id, operationId, values }),
          operationId,
        );
        if (!activeOperation(next)) await load();
      } catch {
        if (current()) settle({ operationId, itemId: item.id, intent: action.intent });
        else finishUnknown(operationId, true);
      }
    } finally {
      pending.current = false;
      if (alive.current) setRequesting(false);
    }
  };
  const operate = async (kind: 'cancel' | 'respond') => {
    if (!current() || pending.current || !operation || unknown.state || !client.manage) return;
    pending.current = true;
    setRequesting(true);
    setFailure(undefined);
    operationVersion.current++;
    const id = operation.operationId;
    const value = callback.trim();
    setCallback('');
    try {
      const result = await client.manage(
        kind === 'respond'
          ? { operation: kind, operationId: id, value }
          : { operation: kind, operationId: id },
      );
      accept(result, id, kind !== 'cancel');
      if (kind === 'cancel' && current()) {
        if (section === 'bots') setFailure('authCancelled');
        setOperation(undefined);
      }
      if (current() && !activeOperation(result as Operation)) await load();
    } catch {
      if (!current()) return;
      if (kind === 'cancel') settle({ operationId: id, itemId: operationItem });
      else if (section === 'providers') report('failed', id, operationItem);
      else setFailure('authResponseFailed');
    } finally {
      pending.current = false;
      if (alive.current) setRequesting(false);
    }
  };
  useEffect(() => {
    if (!online || !activeOperation(operation) || !client.manage) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const version = operationVersion.current;
      try {
        const result = await client.manage!({
          operation: 'status',
          operationId: operation!.operationId,
        });
        if (cancelled || !current()) return;
        if (version !== operationVersion.current) {
          timer = setTimeout(() => void poll(), 1500);
          return;
        }
        const next = accept(result, operation!.operationId);
        if (!activeOperation(next)) {
          await load();
          return;
        }
      } catch {
        if (!cancelled && current() && version === operationVersion.current) {
          const shown = operation!.prompt;
          const signingIn = !!shown && opened.current.has(`${operation!.operationId}:${shown.url}`);
          settle({
            operationId: operation!.operationId,
            itemId: operationItem,
            until: signingIn ? shown!.expiresAt : undefined,
          });
        }
        return;
      }
      if (!cancelled) timer = setTimeout(() => void poll(), 1500);
    };
    timer = setTimeout(() => void poll(), 1000);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [client, online, operation?.operationId, operation?.phase]);
  const prompt =
    online &&
    activeOperation(operation) &&
    operation?.prompt &&
    operation.prompt.expiresAt > Date.now()
      ? operation.prompt
      : undefined;
  const open = async (url: string) => {
    if (!current() || !prompt || url !== prompt.url || prompt.expiresAt <= Date.now())
      throw new Error('EXPIRED');
    if (trial) return;
    const result = await window.electronAPI.openExternal(url);
    if (!result.success) throw new Error('OPEN_FAILED');
  };
  useEffect(() => {
    if (!active || !prompt || !operation || trial || !current()) return;
    const key = `${operation.operationId}:${prompt.url}`;
    if (opened.current.has(key)) return;
    opened.current.add(key);
    void open(prompt.url).catch(() => {
      if (current()) setFailure('authOpenFailed');
    });
  }, [active, prompt?.url, operation?.operationId, online]);
  const readRetry = useBlockRetry({
    failed: failure === 'readFailed' && active && online,
    failures: readFailures,
    retry: () => void load(),
    paused: pageFailed,
  });
  const unreadableNow = section === 'providers' && unknown.state === 'unreadable';
  useEffect(() => {
    if (!unreadableNow) return;
    toast.warning(t('settings.ghosts.remote.unknown'), {
      action: { label: t('cloudSettings.authCheck'), onClick: () => void unknown.reload() },
    });
  }, [unreadableNow]);
  itemsRef.current = items;
  return {
    t,
    phaseText:
      section === 'bots' && !unknown.state && (operation?.phase === 'failed' || operation?.phase === 'expired')
        ? t(`settings.remoteControl.hook.binding.state.${operation.phase}`)
        : undefined,
    progressUnreadable:
      section === 'bots' && unknown.state === 'unreadable' ? { reload: unknown.reload } : undefined,
    settling: !!unknown.state,
    checking: unknown.state === 'checking',
    readFailure: readRetry.exhausted ? { code: readCode, reload: readRetry.reload } : undefined,
    items,
    selected,
    setSelected,
    loading,
    failure,
    setFailure,
    operation,
    operationItem,
    callback,
    setCallback,
    requesting,
    load,
    run,
    operate,
    prompt,
    open,
    busy: activeOperation(operation),
  };
}
