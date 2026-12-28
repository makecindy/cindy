import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  REMOTE_RESOURCE_CHANGED_CHANNEL,
  parseRemoteResourceChangedPayload,
} from '@cindy/device-link';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import { CatalogManagementNotice } from '@/features/plugin/PluginManagementLayout';
import type { CatalogDevice, CatalogDeviceControl } from '@/features/plugin/useCatalogDevice';
import {
  parseRemoteSkillReceipt,
  type RemoteSkillItem,
  type RemoteSkillMutation,
  type RemoteSkillProject,
  type RemoteSkillReceipt,
  type RemoteSkillsSnapshot,
} from '../../../shared/remoteSkills';
import {
  invokeRemoteSkills,
  parseRemoteSkills,
  remoteSkillsCapabilities,
} from './remoteSkillsClient';
import {
  SkillhubTargetContext,
  useSkillhubTarget,
  type SkillhubTarget,
  type RemoteSkillOutcome,
  type SkillhubBrowseApi,
} from './SkillhubTargetContext';
import { SkillhubHomeContent } from './SkillhubHomeView';
import { SkillhubMarketListView } from './SkillhubMarketListView';
import { SkillhubDetailView } from './SkillhubDetailView';
import { SkillhubMarketDetailView } from './SkillhubMarketDetailView';
import { LocalSkillControls } from './components/LocalSkillControls';
import { InstallTargetPicker } from './components/InstallTargetPicker';
import { SkillDetailHeader, SkillDetailPage } from './components/SkillDetailLayout';
import { useMarketSkillUpdate } from './hooks/useMarketSkillUpdate';
import type { MarketSkill } from './hooks/useMarketList';
import { marketInfoViewModel } from './lib/marketInfoViewModel';
import { marketLocalCopies } from './lib/marketLocalCopies';

const POLL_INTERVAL_MS = 1200;
const POLL_MAX_INTERVAL_MS = 15_000;
const LATE_POLL_INTERVAL_MS = 15_000;
const UNREACHABLE_LIMIT_MS = 2 * 60_000;
const MIN_FAILURES = 3;
const MISSING_LIMIT = 3;
const OPERATION_LIFETIME_MS = 16 * 60_000;

interface RemoteSkillOperation {
  id: string;
  key: string;
  kind: RemoteSkillMutation;
  name: string;
  version?: string;
  item?: Pick<RemoteSkillItem, 'id' | 'revision'>;
  market?: { name: string; scope: 'market' | 'team' };
  projectId?: string;
  startedAt: number;
  accepted: boolean;
  sequence: number;
  attempts: number;
  failures: number;
  failingSince: number;
  missing: number;
  forgotten: boolean;
  succeeded: boolean;
  resolve(result: RemoteSkillOutcome): void;
}

const isSettled = (receipt: RemoteSkillReceipt) =>
  ['succeeded', 'cancelled', 'failed'].includes(receipt.phase);
const isPeerOffline = (code?: string) =>
  code === 'DEVICE_LINK_DEVICE_OFFLINE' || code === 'DEVICE_LINK_NOT_CONNECTED';
const isExpired = (operation: RemoteSkillOperation) =>
  Date.now() - operation.startedAt >= OPERATION_LIFETIME_MS;
const isTrackable = (operation: RemoteSkillOperation) =>
  !operation.forgotten && !isExpired(operation);
function resetFailures(operation: RemoteSkillOperation) {
  operation.attempts = 0;
  operation.failures = 0;
  operation.failingSince = 0;
  operation.missing = 0;
}

function matchesResult(snapshot: RemoteSkillsSnapshot, operation: RemoteSkillOperation): boolean {
  const matchesCopy = (item: RemoteSkillItem) =>
    !!operation.market &&
    item.market?.name === operation.market.name &&
    (item.market?.catalogScope ?? 'market') === operation.market.scope &&
    item.version === operation.version;
  if (operation.kind === 'install')
    return snapshot.items.some(
      (item) =>
        matchesCopy(item) &&
        item.projectId === operation.projectId &&
        (!!operation.projectId || item.scope === 'global'),
    );
  const item = snapshot.items.find((entry) => entry.id === operation.item?.id);
  if (operation.kind === 'uninstall') return !item;
  if (operation.kind === 'update') return !!item && matchesCopy(item);
  return item?.enabled === (operation.kind === 'enable');
}

type Detail = {
  local?: SkillhubSkill;
  market?: MarketSkill;
  showingMarket: boolean;
  uninstalled?: boolean;
};

interface RemoteSkillsPageProps {
  device: CatalogDevice;
  online: boolean;
  embedded?: boolean;
  active?: boolean;
  deviceControl?: CatalogDeviceControl;
  onSelectCatalogTab?: (tab: 'plugins' | 'skills') => void;
  hideManagingNotice?: boolean;
}

export function RemoteSkillsPage(props: RemoteSkillsPageProps) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const key = JSON.stringify([owner.dataOwnerId, owner.generation, props.device.deviceId]);
  return <RemoteSkillsDevicePage key={key} {...props} />;
}

function RemoteSkillsDevicePage({
  device,
  online,
  embedded,
  active = true,
  deviceControl,
  onSelectCatalogTab,
  hideManagingNotice = false,
}: RemoteSkillsPageProps) {
  const { t } = useTranslation();
  const [snapshot, setSnapshot] = useState<RemoteSkillsSnapshot | null>(null);
  const [capabilities, setCapabilities] = useState({ management: false, catalog: false });
  const [status, setStatus] = useState<'readFailed' | 'unknown' | null>(null);
  const [unconfirmed, setUnconfirmed] = useState<RemoteSkillMutation | null>(null);
  const [releases, setReleases] = useState(0);
  const [checked, setChecked] = useState(false);
  const [page, setPage] = useState<'home' | 'market'>('home');
  const [visitedMarket, setVisitedMarket] = useState(false);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [receipt, setReceipt] = useState<RemoteSkillReceipt | null>(null);
  const owner = useRef(getDataOwnerGeneration()).current;
  const alive = useRef(true),
    onlineRef = useRef(online),
    activeRef = useRef(active),
    revision = useRef(0);
  onlineRef.current = online;
  activeRef.current = active;
  const operation = useRef<RemoteSkillOperation | null>(null);
  const released = useRef(new Map<string, RemoteSkillOperation>());
  const confirmedUninstalls = useRef(new Map<string, { root: string }>());
  const checkingReleased = useRef(false);
  const translate = useRef(t);
  translate.current = t;
  const confirming = useRef(new Set<string>());
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const current = useCallback(() => alive.current && isDataOwnerGenerationCurrent(owner), [owner]);
  const writable = useCallback(() => current() && onlineRef.current, [current]);
  const invoke = useCallback(
    (action: string, input?: Record<string, unknown>, item?: RemoteSkillItem) =>
      invokeRemoteSkills(device.deviceId, action, input, item),
    [device.deviceId],
  );
  const rootFor = useCallback(
    (item: Pick<RemoteSkillItem, 'id' | 'revision'>) =>
      `remote-skill/${encodeURIComponent(device.deviceId)}/${owner.generation}/${item.id}/${item.revision}`,
    [device.deviceId, owner],
  );
  const toSkill = useCallback(
    (item: RemoteSkillItem): SkillhubSkill => {
      const root = rootFor(item);
      const entryFile =
        item.entryFile && !/[\\/]/.test(item.entryFile) && !['.', '..'].includes(item.entryFile)
          ? item.entryFile
          : item.kind === 'skill'
            ? 'SKILL.md'
            : `${item.name}.md`;
      return {
        id: item.id,
        urlKey: item.id,
        sourceKey: item.id,
        engine: 'claude-code',
        kind: item.kind,
        scope: item.scope,
        name: item.name,
        description: item.description,
        absolutePath: root,
        discoveredPath: root,
        mdPath: `${root}/${entryFile}`,
        files: [],
        projectRoot: item.projectId ? `remote-project/${item.projectId}` : item.project,
        projectHash: item.projectId,
        linkedEngines: item.engines.map((label) => ({ engine: 'claude-code' as const, label })),
        cindyEnabled: item.enabled,
        canUninstall: item.canUninstall,
        managedByPlugin: item.managedByPlugin,
        builtIn: item.builtIn,
        registrySkillName: item.market?.name,
        registryEntry: item.market
          ? {
              version: item.version ?? '',
              catalogScope: item.market.catalogScope,
              origin: item.market.origin ?? 'installed',
              authorId: item.market.authorId ?? '',
              folderHash: '',
              installedAt: 0,
              updatedAt: 0,
            }
          : null,
      };
    },
    [rootFor],
  );
  const confirmUninstall = useCallback((operation: RemoteSkillOperation) => {
    if (operation.kind !== 'uninstall' || !operation.item) return;
    confirmedUninstalls.current.set(operation.item.id, { root: rootFor(operation.item) });
  }, [rootFor]);
  const readSnapshot = useCallback(async (): Promise<RemoteSkillsSnapshot | null> => {
    if (!writable()) return null;
    const read = ++revision.current;
    const succeeded = [...released.current.values()].filter((entry) => entry.succeeded);
    const confirmed = [...confirmedUninstalls.current];
    try {
      const nextCapabilities = await remoteSkillsCapabilities(device.deviceId);
      if (!writable() || read !== revision.current) return null;
      setCapabilities(nextCapabilities);
      setChecked(true);
      if (!nextCapabilities.management) return null;
      const next = parseRemoteSkills(await invoke('snapshot', { installedOnly: true }));
      if (!writable() || read !== revision.current) return null;
      setSnapshot(next);
      snapshotRef.current = next;
      const removed = new Map<string, string>();
      for (const [id, proof] of confirmed) {
        if (confirmedUninstalls.current.get(id) !== proof) continue;
        const item = next.items.find((entry) => entry.id === id);
        if (item && rootFor(item) === proof.root) continue;
        if (!item) removed.set(id, proof.root);
        confirmedUninstalls.current.delete(id);
      }
      setDetail((previous) => {
        if (!previous?.local) return previous;
        const local = previous.local;
        const item = next.items.find((entry) => entry.id === local.id);
        if (item) return { ...previous, local: toSkill(item), uninstalled: false };
        if (removed.get(local.id) === local.absolutePath) return { ...previous, uninstalled: true };
        return previous;
      });
      for (const entry of succeeded)
        if (released.current.get(entry.key) === entry && matchesResult(next, entry))
          released.current.delete(entry.key);
      setStatus((previous) => (previous === 'readFailed' ? null : previous));
      return next;
    } catch {
      if (writable() && read === revision.current) setStatus('readFailed');
      return null;
    }
  }, [device.deviceId, invoke, rootFor, toSkill, writable]);
  const refresh = useCallback(
    async () => ((await readSnapshot())?.items ?? []).map(toSkill),
    [readSnapshot, toSkill],
  );
  const query = useCallback(
    async (id: string) =>
      parseRemoteSkillReceipt(await invoke('operation', { operationId: id }), id),
    [invoke],
  );
  const accept = useCallback(
    (next: RemoteSkillReceipt) => {
      const pending = operation.current;
      if (!current() || !pending || next.operationId !== pending.id) return;
      pending.accepted = true;
      resetFailures(pending);
      setReceipt(next);
      if (isSettled(next)) {
        confirming.current.delete(next.operationId);
        operation.current = null;
        pending.resolve(next);
        setStatus(null);
        if (next.phase === 'succeeded') {
          if (pending.kind === 'uninstall') {
            pending.succeeded = true;
            released.current.set(pending.key, pending);
            setReleases((count) => count + 1);
            confirmUninstall(pending);
          }
          void refresh();
        }
      } else setStatus((previous) => (previous === 'unknown' ? null : previous));
    },
    [confirmUninstall, current, refresh],
  );
  const release = useCallback(
    async (pending: RemoteSkillOperation, forgotten = false) => {
      if (operation.current !== pending) return;
      operation.current = null;
      pending.forgotten = forgotten;
      resetFailures(pending);
      released.current.set(pending.key, pending);
      setReleases((count) => count + 1);
      setReceipt(null);
      pending.resolve({ operationId: pending.id, phase: 'unconfirmed' });
      const read = (await readSnapshot()) ?? (await readSnapshot());
      if (!current()) return;
      if (!operation.current) setStatus((previous) => (previous === 'unknown' ? null : previous));
      if (pending.succeeded || released.current.get(pending.key) !== pending) return;
      if (read && forgotten) released.current.delete(pending.key);
      setUnconfirmed(pending.kind);
      toast.warning(
        translate.current(
          !read
            ? 'skillhub.remote.unconfirmedUnread'
            : pending.kind === 'install'
              ? 'skillhub.remote.unconfirmedInstall'
              : 'skillhub.remote.unconfirmed',
        ),
      );
    },
    [current, readSnapshot],
  );
  const settleLate = useCallback(
    async (late: RemoteSkillOperation, next: RemoteSkillReceipt) => {
      if (
        checkingReleased.current ||
        !isSettled(next) ||
        late.succeeded ||
        released.current.get(late.key) !== late
      )
        return;
      if (next.phase === 'succeeded') {
        late.succeeded = true;
        confirmUninstall(late);
      } else released.current.delete(late.key);
      confirming.current.delete(late.id);
      setReleases((count) => count + 1);
      if ([...released.current.values()].every((entry) => entry.succeeded)) setUnconfirmed(null);
      if (!operation.current) setStatus((previous) => (previous === 'unknown' ? null : previous));
      const refreshed = readSnapshot();
      if (next.phase === 'cancelled') return void (await refreshed);
      const values = { name: late.name, version: late.version, suffix: '' };
      const keys: Record<RemoteSkillMutation, [string, string]> = {
        install: ['skillhub.installPicker.installSuccess', 'skillhub.installPicker.installFailed'],
        update: ['skillhub.detail.updatedToast', 'skillhub.marketCard.updateFailed'],
        uninstall: ['skillhub.detail.uninstalledToast', 'skillhub.management.uninstallFailed'],
        enable: ['skillhub.management.enabledToast', 'skillhub.management.toggleFailed'],
        disable: ['skillhub.management.disabledToast', 'skillhub.management.toggleFailed'],
      };
      if (next.phase === 'succeeded') toast.success(translate.current(keys[late.kind][0], values));
      else toast.error(translate.current(keys[late.kind][1], values));
      await refreshed;
    },
    [confirmUninstall, readSnapshot],
  );
  const poll = useCallback(async () => {
    const pending = operation.current;
    if (!pending || !writable()) return;
    const sequence = ++pending.sequence;
    try {
      const next = await query(pending.id);
      if (!current() || operation.current !== pending) return;
      if (!isSettled(next) && sequence !== pending.sequence) return;
      accept(next);
      if (!isSettled(next) && isExpired(pending)) void release(pending);
    } catch (error) {
      if (!writable() || operation.current !== pending || sequence !== pending.sequence) return;
      const code = extractIpcError(error)?.code;
      pending.attempts++;
      pending.missing = code === 'NOT_FOUND' && pending.accepted ? pending.missing + 1 : 0;
      if (isPeerOffline(code)) {
        pending.failures = 0;
        pending.failingSince = 0;
      } else {
        pending.failures++;
        pending.failingSince ||= Date.now();
      }
      setStatus('unknown');
      if (pending.missing >= MISSING_LIMIT) void release(pending, true);
      else if (
        isExpired(pending) ||
        (pending.failures >= MIN_FAILURES &&
          Date.now() - pending.failingSince >= UNREACHABLE_LIMIT_MS)
      )
        void release(pending);
    }
  }, [accept, current, query, release, writable]);
  const trackReleased = useCallback(async () => {
    for (const late of [...released.current.values()]) {
      if (!writable()) return;
      if (!isTrackable(late) || released.current.get(late.key) !== late) continue;
      if (late.succeeded) {
        await readSnapshot();
        continue;
      }
      try {
        const next = await query(late.id);
        if (!current()) return;
        late.accepted = true;
        late.missing = 0;
        await settleLate(late, next);
      } catch (error) {
        const missing = extractIpcError(error)?.code === 'NOT_FOUND' && late.accepted;
        late.missing = missing ? late.missing + 1 : 0;
        if (late.missing < MISSING_LIMIT) continue;
        late.forgotten = true;
        if ((await readSnapshot()) && released.current.get(late.key) === late)
          released.current.delete(late.key);
      }
    }
  }, [current, query, readSnapshot, settleLate, writable]);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      const pending = operation.current;
      if (pending) {
        pending.resolve({ operationId: pending.id, phase: 'cancelled' });
        if (isDataOwnerGenerationCurrent(owner))
          void invoke('cancel', { operationId: pending.id }).catch(() => {});
      }
    };
  }, [invoke, owner]);
  useEffect(() => {
    if (!online) {
      revision.current++;
      const pending = operation.current;
      if (!pending) return;
      resetFailures(pending);
      const timer = setTimeout(
        () => void release(pending),
        Math.max(0, pending.startedAt + OPERATION_LIFETIME_MS - Date.now()),
      );
      return () => clearTimeout(timer);
    }
    if (active) {
      void refresh();
      void poll();
      void trackReleased();
    }
  }, [online, active, refresh, poll, trackReleased, release]);
  useEffect(() => {
    if (!online || !operation.current) return;
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const schedule = () => {
      if (stopped || !operation.current) return;
      const delay = POLL_INTERVAL_MS * 2 ** Math.min(operation.current.attempts, 4);
      timer = setTimeout(
        () => void poll().finally(schedule),
        Math.min(delay, POLL_MAX_INTERVAL_MS),
      );
    };
    schedule();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [online, receipt?.operationId, poll]);
  useEffect(() => {
    if (!online) return;
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const schedule = () => {
      if (stopped || ![...released.current.values()].some(isTrackable)) return;
      timer = setTimeout(() => void trackReleased().finally(schedule), LATE_POLL_INTERVAL_MS);
    };
    schedule();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [online, releases, trackReleased]);
  useEffect(() => {
    if (!online || receipt?.phase !== 'confirmation' || confirming.current.has(receipt.operationId))
      return;
    const id = receipt.operationId;
    confirming.current.add(id);
    void window.electronAPI.deviceLink
      .confirmSkillMutation(device.deviceId, id)
      .then((result) => {
        if (!current()) return;
        const next = parseRemoteSkillReceipt(result, id);
        if (operation.current?.id === id) return accept(next);
        const late = [...released.current.values()].find((entry) => entry.id === id);
        if (late) void settleLate(late, next);
      })
      .catch(() => {
        confirming.current.delete(id);
        if (current() && operation.current?.id === id) setStatus('unknown');
      });
  }, [online, receipt, device.deviceId, current, accept, settleLate]);
  useEffect(() => {
    const focus = () => {
      if (active) void refresh();
    };
    window.addEventListener('focus', focus);
    const off = window.electronAPI.deviceLink.onRemotePush((push, stamp) => {
      if (
        active &&
        push.deviceId === device.deviceId &&
        push.channel === REMOTE_RESOURCE_CHANGED_CHANNEL &&
        parseRemoteResourceChangedPayload(push.payload)?.collectionId === 'skills' &&
        isDeviceLinkRemotePushCurrent(push, stamp)
      )
        void refresh();
    });
    return () => {
      off();
      window.removeEventListener('focus', focus);
    };
  }, [active, device.deviceId, refresh]);

  const mutate = useCallback(
    async (
      kind: RemoteSkillMutation,
      skill?: SkillhubSkill,
      market?: { name: string; catalogScope?: 'market' | 'team'; latestVersion: string },
      project?: RemoteSkillProject,
    ) => {
      if (!writable() || !capabilities.management || operation.current || checkingReleased.current)
        throw new Error('UNAVAILABLE');
      const scope = market?.catalogScope ?? 'market';
      const key = skill
        ? `item:${skill.id}`
        : JSON.stringify([kind, scope, market?.name, project?.id]);
      const version = market?.latestVersion;
      const adopt = (next: RemoteSkillOperation) =>
        new Promise<RemoteSkillOutcome>((resolve) => {
          operation.current = Object.assign(next, { resolve });
          setUnconfirmed(null);
        });
      const previous = released.current.get(key);
      if (previous) {
        const same =
          previous.kind === kind &&
          previous.version === version &&
          (!skill || (!!previous.item && rootFor(previous.item) === skill.absolutePath));
        const wasConfirmed = previous.succeeded;
        const unknown = () => {
          if (current() && activeRef.current)
            toast.warning(
              translate.current(
                previous.succeeded
                  ? 'skillhub.remote.readFailed'
                  : 'skillhub.remote.unconfirmedUnread',
              ),
            );
          return { operationId: previous.id, phase: 'unconfirmed' as const };
        };
        checkingReleased.current = true;
        try {
          let earlier: RemoteSkillReceipt | null = null;
          if (!previous.forgotten && !previous.succeeded) {
            try {
              earlier = await query(previous.id);
            } catch (error) {
              if (extractIpcError(error)?.code !== 'NOT_FOUND') return unknown();
            }
          }
          if (!writable()) return unknown();
          if (earlier && !isSettled(earlier)) {
            if (!same) throw new Error('UNAVAILABLE');
            released.current.delete(key);
            const completion = adopt(previous);
            accept(earlier);
            return completion;
          }
          if (earlier?.phase === 'succeeded') {
            previous.succeeded = true;
            confirmUninstall(previous);
          }
          const read = await readSnapshot();
          if (!read || !writable()) return unknown();
          const matches = matchesResult(read, previous);
          const done = matches && (kind !== 'uninstall' || previous.succeeded);
          released.current.delete(key);
          confirming.current.delete(previous.id);
          setReleases((count) => count + 1);
          if ([...released.current.values()].every((entry) => entry.succeeded)) setUnconfirmed(null);
          setStatus((previous) => (previous === 'unknown' ? null : previous));
          if (same && done && !wasConfirmed)
            return { operationId: previous.id, phase: 'succeeded' as const };
          if (previous.succeeded || (same && matches)) {
            if ((!same || !done) && activeRef.current)
              toast.warning(
                translate.current(
                  kind === 'install' ? 'skillhub.remote.unconfirmedInstall' : 'skillhub.remote.unconfirmed',
                ),
              );
            return { operationId: previous.id, phase: 'unconfirmed' as const };
          }
        } finally {
          checkingReleased.current = false;
        }
      }
      const item = skill
        ? snapshotRef.current?.items.find((entry) => entry.id === skill.id)
        : undefined;
      if (skill && (!item || rootFor(item) !== skill.absolutePath)) throw new Error('STALE_TARGET');
      const id = crypto.randomUUID();
      const completion = adopt({
        id,
        key,
        kind,
        name: skill?.name ?? market?.name ?? '',
        version,
        item: item && { id: item.id, revision: item.revision },
        market: market && { name: market.name, scope },
        projectId: project?.id,
        startedAt: Date.now(),
        accepted: false,
        sequence: 0,
        attempts: 0,
        failures: 0,
        failingSince: 0,
        missing: 0,
        forgotten: false,
        succeeded: false,
        resolve: () => {},
      });
      setReceipt({ operationId: id, phase: 'running' });
      void (async () => {
        try {
          const next = parseRemoteSkillReceipt(
            await invoke(
              'begin',
              {
                operationId: id,
                kind,
                ...(market
                  ? {
                      name: market.name,
                      catalogScope: market.catalogScope ?? 'market',
                      version: market.latestVersion,
                    }
                  : {}),
                ...(project ? { projectId: project.id, projectRevision: project.revision } : {}),
              },
              item,
            ),
            id,
          );
          if (!current() || operation.current?.id !== id) return;
          accept(next);
        } catch (error) {
          if (current() && operation.current?.id === id) {
            const code = extractIpcError(error)?.code;
            if (
              code &&
              [
                'NOT_FOUND',
                'INVALID_PARAMS',
                'UNSUPPORTED_CAPABILITY',
                'PERMISSION_DENIED',
              ].includes(code)
            ) {
              accept({ operationId: id, phase: 'failed' });
              void refresh();
              return;
            }
            setReceipt({ operationId: id, phase: 'running' });
            setStatus('unknown');
          }
        }
      })();
      return completion;
    },
    [accept, capabilities.management, confirmUninstall, current, invoke, query, readSnapshot, refresh, rootFor, writable],
  );
  const api = useMemo<SkillhubBrowseApi>(() => {
    const catalog = async <T,>(method: string, input: Record<string, unknown>): Promise<T> => {
      if (!writable()) throw new Error('UNAVAILABLE');
      const result = await invoke('catalog', { method, ...input });
      if (!writable()) throw new Error('STALE_TARGET');
      if (
        !result ||
        typeof result !== 'object' ||
        typeof (result as { success?: unknown }).success !== 'boolean'
      )
        throw new Error('INVALID_RESPONSE');
      return result as T;
    };
    const read = async <T,>(virtualPath: string, children: boolean): Promise<T> => {
      if (!writable()) throw new Error('UNAVAILABLE');
      const item = snapshotRef.current?.items.find(
        (entry) => virtualPath === rootFor(entry) || virtualPath.startsWith(`${rootFor(entry)}/`),
      );
      if (!item) throw new Error('STALE_TARGET');
      const relative = virtualPath.slice(rootFor(item).length).replace(/^\//, '');
      if (!capabilities.catalog && !children && virtualPath === toSkill(item).mdPath) {
        const result = (await invoke('detail', {}, item)) as { markdown?: unknown };
        if (!writable() || typeof result?.markdown !== 'string')
          throw new Error('INVALID_RESPONSE');
        return { success: true, content: result.markdown } as T;
      }
      const result = await invoke(children ? 'children' : 'read-file', { path: relative }, item);
      if (!writable()) throw new Error('STALE_TARGET');
      return result as T;
    };
    return {
      listMarket: (params) => catalog('list', { ...params, scope: params?.scope ?? 'market' }),
      listCategories: (params) => catalog('categories', { scope: params?.scope ?? 'market' }),
      info: (name, scope) => catalog('info', { name, scope: scope ?? 'market' }),
      getPublishedFiles: ({ catalogScope, ...params }) =>
        catalog('files', { ...params, scope: catalogScope ?? 'market' }),
      readPublishedFile: ({ catalogScope, ...params }) =>
        catalog('file', { ...params, scope: catalogScope ?? 'market' }),
      getScanStatus: ({ slug, catalogScope, ...params }) =>
        catalog('scan-status', { ...params, name: slug, scope: catalogScope ?? 'market' }),
      listChildren: ({ dirPath }) => read(dirPath, true),
      readSkill: ({ mdPath }) => read(mdPath, false),
      readSiblingFile: ({ filePath }) => read(filePath, false),
    };
  }, [capabilities.catalog, invoke, rootFor, toSkill, writable]);
  const skills = useMemo(() => (snapshot?.items ?? []).map(toSkill), [snapshot, toSkill]);
  const projects = useMemo(
    () =>
      (snapshot?.projects ?? []).map((project) => ({
        projectRoot: `remote-project/${project.id}`,
        displayName: project.name,
        hash: project.id,
        target: project,
      })),
    [snapshot],
  );
  const state = useMemo<SkillhubTarget['state']>(
    () => ({
      skills,
      projects,
      sources: [],
      loading: !snapshot,
      error: status,
      bootstrapped: !!snapshot,
      learnSkillEnabled: false,
      syncResults: new Map(),
      syncError: null,
      availableUninstalledCount: 0,
    }),
    [skills, projects, snapshot, status],
  );
  const target = useMemo<SkillhubTarget>(() => {
    return {
      deviceId: device.deviceId,
      name: device.name,
      ready: online && capabilities.catalog,
      writable: online && capabilities.management && !operation.current,
      state,
      projects,
      api,
      refresh,
      current,
      mutate,
      openLocal: (skill) => setDetail({ local: skill, showingMarket: false }),
      openMarket: (market) => setDetail({ market, showingMarket: true }),
      openMarketList: () => {
        setVisitedMarket(true);
        setPage('market');
      },
      back: () => {
        if (detail) setDetail(null);
        else setPage('home');
      },
      displayPath: (value) => {
        const item = snapshot?.items.find(
          (entry) => value === rootFor(entry) || value.startsWith(`${rootFor(entry)}/`),
        );
        const project = item?.project ? ` · ${item.project}` : '';
        return item
          ? `${device.name}${project} · ${item.name}${value.slice(rootFor(item).length)}`
          : device.name;
      },
    };
  }, [
    snapshot,
    state,
    projects,
    device.deviceId,
    device.name,
    online,
    capabilities,
    api,
    refresh,
    current,
    mutate,
    detail,
    rootFor,
    receipt,
  ]);
  const managingOnly =
    online && !status && !unconfirmed && !(checked && !capabilities.catalog) && !!snapshot;
  const notice = hideManagingNotice && managingOnly ? null : (
    <CatalogManagementNotice
      className="mb-0"
      title={t('settings.ghosts.remote.managingTarget', { device: device.name })}
      warning={!online || !!status || !!unconfirmed}
      action={
        online && (status || unconfirmed || (checked && !capabilities.catalog)) ? (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              if (operation.current) void poll();
              else {
                if (!status && ![...released.current.values()].some(isTrackable))
                  setUnconfirmed(null);
                void refresh();
                void trackReleased();
              }
            }}
          >
            {t('settings.ghosts.remote.retry')}
          </Button>
        ) : null
      }
    >
      {!online
        ? t('settings.ghosts.remote.offlineNotice', { device: device.name })
        : unconfirmed && status !== 'unknown'
          ? t(
              status === 'readFailed'
                ? 'skillhub.remote.unconfirmedUnread'
                : unconfirmed === 'install'
                  ? 'skillhub.remote.unconfirmedInstall'
                  : 'skillhub.remote.unconfirmed',
            )
          : status
            ? t(
                status === 'readFailed'
                  ? 'skillhub.remote.readFailed'
                  : 'settings.ghosts.remote.unknown',
              )
          : checked && !capabilities.catalog
            ? t('skillhub.remote.unsupported')
            : !snapshot
              ? t('skillhub.remote.loading')
              : t('settings.ghosts.remote.managingDescription')}
    </CatalogManagementNotice>
  );
  return (
    <SkillhubTargetContext.Provider value={target}>
      <div className="relative h-full min-h-0 w-full">
        <div
          className="absolute inset-0"
          style={{ visibility: page === 'home' && !detail ? 'visible' : 'hidden' }}
          aria-hidden={page !== 'home' || !!detail}
          inert={page !== 'home' || !!detail}
        >
          <SkillhubHomeContent
            deviceControl={deviceControl}
            embedded={embedded}
            active={active && page === 'home' && !detail}
            onSelectCatalogTab={onSelectCatalogTab}
            notice={notice}
          />
        </div>
        {visitedMarket && (
          <div
            className="absolute inset-0"
            style={{ visibility: page === 'market' && !detail ? 'visible' : 'hidden' }}
            aria-hidden={page !== 'market' || !!detail}
            inert={page !== 'market' || !!detail}
          >
            <SkillhubMarketListView active={active && page === 'market' && !detail} />
          </div>
        )}
        {detail && (
          <RemoteSkillDetail
            key={detail.local?.id ?? `${detail.market?.catalogScope}:${detail.market?.name}`}
            detail={detail}
            onChange={setDetail}
          />
        )}
      </div>
    </SkillhubTargetContext.Provider>
  );
}

function RemoteSkillDetail({
  detail,
  onChange,
}: {
  detail: Detail;
  onChange: Dispatch<SetStateAction<Detail | null>>;
}) {
  const target = useSkillhubTarget()!;
  const { t } = useTranslation();
  const explicit = target.state.skills.find((skill) => skill.id === detail.local?.id);
  const local = explicit ?? (detail.uninstalled ? undefined : detail.local);
  const stale = !!local && !explicit;
  const [market, setMarket] = useState<MarketSkill | null>(detail.market ?? null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const update = useMarketSkillUpdate();
  const reference = local?.registryEntry
    ? {
        name: local.registrySkillName ?? local.name,
        catalogScope: local.registryEntry.catalogScope,
      }
    : detail.market;
  useEffect(() => {
    if (!reference || !target.ready) return;
    let cancelled = false;
    void target.api
      .info(reference.name, reference.catalogScope)
      .then((result) => {
        if (!cancelled && result.success && result.info)
          setMarket(marketInfoViewModel(result.info, local ?? null, reference.catalogScope));
      })
      .catch(() => {
        if (!cancelled) toast.error(t('skillhub.unifiedDetail.marketUnavailable'));
      });
    return () => {
      cancelled = true;
    };
  }, [
    reference?.name,
    reference?.catalogScope,
    target.api,
    target.ready,
    local?.registryEntry?.version,
    t,
  ]);
  const copies = market
    ? marketLocalCopies(target.state.skills, market)
    : local
      ? [local]
      : [];
  const selected = local ?? copies[0];
  useEffect(() => {
    if (!detail.uninstalled) return;
    onChange((previous) =>
      previous === detail ? (market ? { market, showingMarket: true } : null) : previous,
    );
  }, [detail, market, onChange]);
  const navigation = (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--border-default)] px-4 py-2">
      <div
        className="flex items-center gap-1"
        role="group"
        aria-label={t('skillhub.unifiedDetail.contentSource')}
      >
        {selected && (
          <Button
            variant={detail.showingMarket ? 'secondary' : 'primary'}
            aria-pressed={!detail.showingMarket}
            onClick={() => onChange({ ...detail, local: selected, showingMarket: false, uninstalled: false })}
          >
            {t('skillhub.unifiedDetail.local')}
          </Button>
        )}
        {market && (
          <Button
            variant={detail.showingMarket ? 'primary' : 'secondary'}
            aria-pressed={detail.showingMarket}
            onClick={() => onChange({ ...detail, market, showingMarket: true })}
          >
            {t('skillhub.unifiedDetail.market')}
          </Button>
        )}
      </div>
      {copies.length > 1 && (
        <Select
          label={t('skillhub.sidebar.marketInstalledHeading')}
          value={selected?.id ?? ''}
          className="max-w-sm"
          onValueChange={(id) => {
            const copy = copies.find((entry) => entry.id === id);
            if (copy) onChange({ ...detail, local: copy, uninstalled: false });
          }}
          options={copies.map((copy) => ({
            value: copy.id,
            label: `${
              copy.scope === 'global'
                ? t('skillhub.detail.scopeGlobal')
                : (target.projects.find((project) => project.projectRoot === copy.projectRoot)
                    ?.displayName ?? '')
            } · ${target.displayPath(copy.absolutePath)}`,
          }))}
        />
      )}
      {detail.showingMarket && selected && (
        <span
          className="min-w-0 truncate text-xs text-[var(--text-secondary)]"
          title={target.displayPath(selected.absolutePath)}
        >
          {target.displayPath(selected.absolutePath)}
        </span>
      )}
    </div>
  );
  if (!detail.showingMarket && selected)
    return (
      <SkillhubTargetContext.Provider value={stale ? { ...target, writable: false } : target}>
        <SkillhubDetailView entryOverride={selected} renderNavigation={() => navigation} />
      </SkillhubTargetContext.Provider>
    );
  if (!market)
    return (
      <SkillDetailPage>
        <SkillDetailHeader
          title={local?.name ?? detail.market?.name ?? ''}
          backLabel={t('skillhub.detail.backToSkillhub')}
          onBack={target.back}
        />
        {navigation}
      </SkillDetailPage>
    );
  const currentMarket = marketInfoViewModel(market, selected ?? null, market.catalogScope);
  return (
    <>
      <SkillhubMarketDetailView
        skill={currentMarket}
        onClose={target.back}
        navigation={navigation}
        primaryAction="clone"
        onClone={() => setPickerOpen(true)}
        learnSkillEnabled={false}
        onUpdate={stale ? undefined : update.update}
        updating={update.updatingNames.has(market.name)}
        localActions={
          selected ? (
            <LocalSkillControls key={selected.id} skill={selected} disabled={stale || !target.writable} />
          ) : null
        }
      />
      <InstallTargetPicker
        open={pickerOpen}
        skill={currentMarket}
        onClose={() => setPickerOpen(false)}
        onInstallComplete={() => {
          setPickerOpen(false);
          void target.refresh();
        }}
      />
    </>
  );
}
