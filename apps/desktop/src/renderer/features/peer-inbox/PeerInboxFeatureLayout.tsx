import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, SlidersHorizontal, Users } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import type { PeerInboxArrival, PeerInboxMessage, PeerInboxSnapshot, PeerInboxThread } from '@/../shared/peerInbox';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useIsContentHeaderHidden } from '@/components/layout/ContentHeader';
import { InvisibleWindowDragStrip, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { ChromeIconButton } from '@/components/title-bar/ChromeIconButton';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useRegisterCCAgentSidebar } from '@/features/cc-agent/useRegisterCCAgentSidebar';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { ShareAvatar } from '@/features/provider-share/ShareAvatar';
import { cn } from '@/lib/utils';

import { PeerInboxPeople } from './PeerInboxPeople';
import {
  patchPeerInboxPreferences,
  PeerInboxArrivalSelect,
  peerInboxDeviceLabel,
  PeerInboxSettingsPanel,
  PeerInboxWelcome,
  reportPeerInboxError,
} from './PeerInboxSettings';
import {
  formatPeerInboxClock,
  peerInboxDisplayName,
  peerInboxEntries,
  peerInboxPerson,
  peerInboxPersonLine,
  type PeerInboxEntry,
  type PeerInboxStatus,
} from './peerInboxView';
import { usePeerInbox } from './usePeerInbox';

const WAITING_ON_USER: ReadonlySet<PeerInboxStatus> = new Set(['ask', 'failed', 'capped']);
const PAGE = 'relative flex h-full w-full flex-col bg-content-area';

function PageDragStrip() {
  return useIsContentHeaderHidden() ? <InvisibleWindowDragStrip /> : null;
}

export function PeerInboxFeatureLayout() {
  useRegisterCCAgentSidebar();
  const { t } = useTranslation();
  const { snapshot } = usePeerInbox();
  if (!snapshot) return <div className={PAGE}><PageDragStrip /></div>;
  if (!snapshot.available || !snapshot.settings) {
    return (
      <div className={PAGE}>
        <PageDragStrip />
        <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-6 text-center">
          <h1 className="text-15 font-medium text-[var(--text-primary)]">{t('peerInbox.unavailable.title')}</h1>
          <p className="text-13 leading-[1.54] text-[var(--text-secondary)]">{t('peerInbox.unavailable.body')}</p>
        </div>
      </div>
    );
  }
  if (!snapshot.settings.enabled) {
    return (
      <div className={PAGE}>
        <PageDragStrip />
        <PeerInboxWelcome snapshot={snapshot} />
      </div>
    );
  }
  return <Inbox snapshot={snapshot} />;
}

function Inbox({ snapshot }: { snapshot: PeerInboxSnapshot }) {
  const { t } = useTranslation();
  const { act } = usePeerInbox();
  const [view, setView] = useState<'messages' | 'people'>('messages');
  const location = useLocation();
  const navigate = useNavigate();
  const selectedId = location.state?.peerInboxEntryId;
  const selectEntry = (id: string) => {
    void navigate(location, { replace: true, state: { ...location.state, peerInboxEntryId: id } });
  };
  const [settingsOpen, setSettingsOpen] = useState(false);
  const entries = useMemo(() => peerInboxEntries(snapshot), [snapshot]);
  const all = useMemo(() => [...entries.open, ...entries.done], [entries]);
  const selected = all.find(entry => entry.id === selectedId) ?? all[0] ?? null;
  const unseen = snapshot.settings?.unseen ?? 0;

  useEffect(() => {
    if (unseen > 0) void act({ kind: 'seen' });
  }, [act, unseen]);

  if (view === 'people') {
    return (
      <div className={PAGE}>
        <PageDragStrip />
        <PeerInboxPeople snapshot={snapshot} onBack={() => setView('messages')} />
      </div>
    );
  }

  return (
    <div className={cn(PAGE, 'flex-row')}>
      <PageDragStrip />
      <section className="flex w-[300px] shrink-0 flex-col border-r border-[var(--border-default)]">
        <header className="flex shrink-0 items-center gap-1 pb-2 pl-4 pr-2 pt-8">
          <h1 className="min-w-0 flex-1 truncate text-15 font-medium text-[var(--text-primary)]">{t('peerInbox.title')}</h1>
          <div className="relative z-page-float flex shrink-0 items-center gap-1" style={WINDOW_NO_DRAG_STYLE}>
            <ChromeIconButton style={WINDOW_NO_DRAG_STYLE} aria-label={t('peerInbox.people.title')} tooltipSide="bottom" onClick={() => setView('people')}>
              <Users size={15} aria-hidden="true" />
            </ChromeIconButton>
            <Popover open={settingsOpen} onOpenChange={setSettingsOpen}>
              <PopoverTrigger asChild>
                <ChromeIconButton style={WINDOW_NO_DRAG_STYLE} aria-label={t('peerInbox.settings.title')} tooltipSide="bottom">
                  <SlidersHorizontal size={15} aria-hidden="true" />
                </ChromeIconButton>
              </PopoverTrigger>
              <PopoverContent align="start" className="w-[340px] p-0 py-1">
                <PeerInboxSettingsPanel snapshot={snapshot} />
              </PopoverContent>
            </Popover>
          </div>
        </header>
        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          className="mx-2 mb-1 flex min-h-8 shrink-0 items-center gap-2 rounded-lg px-2 text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          <span className="min-w-0 flex-1 truncate text-12 text-[var(--text-secondary)]">
            <span className="font-medium text-[var(--text-primary)]">{summaryText(t, snapshot)}</span>
            <span className="pl-2">{peerInboxDeviceLabel(t, snapshot)}</span>
          </span>
          <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-[var(--text-tertiary)]" />
        </button>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
          {all.length === 0 ? (
            <div className="flex flex-col gap-1 px-2 pt-10 text-center">
              <p className="text-13 font-medium text-[var(--text-primary)]">{t('peerInbox.list.emptyTitle')}</p>
              <p className="text-12 leading-[1.5] text-[var(--text-secondary)] [text-wrap:pretty]">{t('peerInbox.list.emptyHint')}</p>
            </div>
          ) : (
            <>
              <EntryGroup label={t('peerInbox.list.open')} entries={entries.open} selected={selected} snapshot={snapshot} onSelect={selectEntry} />
              <EntryGroup label={t('peerInbox.list.done')} entries={entries.done} selected={selected} snapshot={snapshot} onSelect={selectEntry} />
            </>
          )}
        </div>
      </section>
      <section className="flex min-w-0 flex-1 flex-col">
        {selected?.kind === 'message' && <MessageDetail key={selected.id} entry={selected} snapshot={snapshot} />}
        {selected?.kind === 'request' && <RequestDetail key={selected.id} entry={selected} />}
      </section>
    </div>
  );
}

type Translate = (key: string, options?: Record<string, unknown>) => string;

function summaryText(t: Translate, snapshot: PeerInboxSnapshot): string {
  const { arrival, scheduleMinutes } = snapshot.preferences;
  return arrival === 'scheduled'
    ? t('peerInbox.summary.scheduled', { n: scheduleMinutes })
    : t(`peerInbox.summary.${arrival}`);
}

function resolveMessageDevice(
  message: PeerInboxMessage,
  snapshot: PeerInboxSnapshot,
  t: Translate,
  devices: ReturnType<typeof useDeviceLinkDeviceList>,
): { handlesHere: boolean; thisDeviceId: string | null; deviceLabel: string } {
  const thisDeviceId = snapshot.settings?.thisDevice ?? null;
  const targetDeviceId = message.routeDeviceId ?? snapshot.settings?.deviceId ?? null;
  const handlesHere = Boolean(thisDeviceId && targetDeviceId === thisDeviceId);
  const matchedName = targetDeviceId ? devices?.find(device => device.deviceId === targetDeviceId)?.name?.trim() : null;
  const fallbackName = targetDeviceId === snapshot.settings?.deviceId ? snapshot.preferences.deviceName : null;
  const deviceLabel = matchedName
    || fallbackName
    || (handlesHere ? t('peerInbox.settings.thisDevice') : t('peerInbox.settings.otherDevice'));
  return { handlesHere, thisDeviceId, deviceLabel };
}

function statusText(t: Translate, status: PeerInboxStatus, handlesHere: boolean, deviceLabel: string): string {
  if (status === 'requested' && !handlesHere) {
    return t('peerInbox.status.requestedOn', { device: deviceLabel });
  }
  return t(`peerInbox.status.${status}`);
}

function EntryGroup({ label, entries, selected, snapshot, onSelect }: {
  label: string;
  entries: PeerInboxEntry[];
  selected: PeerInboxEntry | null;
  snapshot: PeerInboxSnapshot;
  onSelect(id: string): void;
}) {
  const { t, i18n } = useTranslation();
  const devices = useDeviceLinkDeviceList();
  if (entries.length === 0) return null;
  return (
    <div className="flex flex-col">
      <div className="flex items-baseline gap-1.5 px-2 pb-1 pt-3 text-12 text-[var(--text-secondary)]">
        <span>{label}</span>
        <span className="tabular-nums">{entries.length}</span>
      </div>
      {entries.map((entry) => {
        const name = peerInboxDisplayName(entry.person);
        const waiting = entry.kind === 'request' || WAITING_ON_USER.has(entry.status);
        return (
          <button
            key={entry.id}
            type="button"
            aria-current={selected?.id === entry.id}
            onClick={() => onSelect(entry.id)}
            className={cn(
              'flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left transition-colors',
              'hover:bg-[var(--surface-hover)] aria-[current=true]:bg-[var(--surface-hover)]',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            )}
          >
            <ShareAvatar displayName={name} avatarUrl={entry.person.avatar} size="md" className="mt-0.5" />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex items-baseline gap-2">
                <span className="min-w-0 flex-1 truncate text-13 font-medium text-[var(--text-primary)]">{name}</span>
                <span className="shrink-0 text-12 tabular-nums text-[var(--text-tertiary)]">
                  {formatPeerInboxClock(entry.at, i18n.language)}
                </span>
              </span>
              {entry.kind === 'message' && !entry.message.recalled && (
                <span className="line-clamp-2 text-13 leading-[1.43] text-[var(--text-primary)] [overflow-wrap:anywhere]">
                  {entry.message.text}
                </span>
              )}
              <span className="flex items-center gap-1.5 text-12 leading-[1.43] text-[var(--text-secondary)]">
                {waiting && <AttentionDot tone="info" size={5} />}
                <span className="min-w-0 truncate">
                  {entry.kind === 'request'
                    ? t('peerInbox.request.status')
                    : (() => {
                        const target = resolveMessageDevice(entry.message, snapshot, t, devices);
                        return statusText(t, entry.status, target.handlesHere, target.deviceLabel);
                      })()}
                </span>
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

function DetailHeader({ entry, trailing }: { entry: PeerInboxEntry; trailing?: React.ReactNode }) {
  const name = peerInboxDisplayName(entry.person);
  const line = peerInboxPersonLine(entry.person);
  return (
    <header className="flex shrink-0 items-center gap-3 border-b border-[var(--border-default)] pb-3 pl-6 pr-4 pt-8">
      <ShareAvatar displayName={name} avatarUrl={entry.person.avatar} size="md" />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-13 font-medium leading-[1.43] text-[var(--text-primary)]">{name}</span>
        {line && <span className="truncate text-12 leading-[1.43] text-[var(--text-secondary)]">{line}</span>}
      </div>
      {trailing && (
        <div className="relative z-page-float shrink-0" style={WINDOW_NO_DRAG_STYLE}>
          {trailing}
        </div>
      )}
    </header>
  );
}

function comparePeerInboxMessages(a: PeerInboxMessage, b: PeerInboxMessage): number {
  const createdAt = a.createdAt.localeCompare(b.createdAt);
  if (createdAt !== 0) return createdAt;
  try {
    const aSeq = BigInt(a.seq);
    const bSeq = BigInt(b.seq);
    if (aSeq !== bSeq) return aSeq < bSeq ? -1 : 1;
  } catch {
    const seq = a.seq.localeCompare(b.seq);
    if (seq !== 0) return seq;
  }
  return a.id.localeCompare(b.id);
}

function peerInboxThreadSnapshotKey(snapshot: PeerInboxSnapshot, threadId: string): string {
  return snapshot.messages
    .filter(item => item.threadId === threadId)
    .map(item => [item.id, item.seq, item.fromId, item.toId, item.createdAt, item.recalled, item.text ?? ''].join('\u0000'))
    .sort()
    .join('\u0001');
}

function useThread(message: PeerInboxMessage, snapshot: PeerInboxSnapshot): PeerInboxThread {
  const [thread, setThread] = useState<PeerInboxThread>({ messages: [message], people: {} });
  const owner = getDataOwnerGeneration();
  const ownerKey = `${owner.dataOwnerId ?? ''}:${owner.generation}`;
  const threadId = message.threadId;
  const currentMessage = useRef(message);
  currentMessage.current = message;
  const snapshotKey = peerInboxThreadSnapshotKey(snapshot, message.threadId);
  const latestSnapshotKey = useRef(snapshotKey);
  latestSnapshotKey.current = snapshotKey;
  const latestSnapshot = useRef(snapshot);
  latestSnapshot.current = snapshot;
  const mounted = useRef(true);
  const inFlightOwnerKey = useRef<string | null>(null);
  const failed = useRef(false);
  const lastSnapshot = useRef(snapshot);
  const lastOwnerKey = useRef(ownerKey);
  const [refreshTick, setRefreshTick] = useState(0);

  const load = useCallback(() => {
    if (inFlightOwnerKey.current === ownerKey) return;
    if (lastOwnerKey.current !== ownerKey) {
      lastOwnerKey.current = ownerKey;
      setThread({ messages: [currentMessage.current], people: {} });
    }
    inFlightOwnerKey.current = ownerKey;
    failed.current = false;
    const requestOwner = getDataOwnerGeneration();
    const requestSnapshotKey = latestSnapshotKey.current;
    const requestSnapshot = latestSnapshot.current;
    let loadedThread: PeerInboxThread | null = null;
    void window.electronAPI.getPeerInboxThread(threadId)
      .then((result) => {
        if (!mounted.current || getDataOwnerGeneration() !== requestOwner) return;
        if (!result.ok) {
          failed.current = true;
          return;
        }
        const data = result.data as PeerInboxThread;
        loadedThread = data;
        if (data.messages.length > 0) {
          setThread({ messages: [...data.messages].sort(comparePeerInboxMessages), people: data.people ?? {} });
        }
      })
      .catch(() => {
        if (mounted.current && getDataOwnerGeneration() === requestOwner) failed.current = true;
      })
      .finally(() => {
        if (inFlightOwnerKey.current === ownerKey) inFlightOwnerKey.current = null;
        const hasUnlistedLoadedMessage = loadedThread?.messages.some(item => item.threadId === threadId
          && !latestSnapshot.current.messages.some(snapshotItem => snapshotItem.id === item.id)) ?? false;
        if (
          mounted.current
          && getDataOwnerGeneration() === requestOwner
          && latestSnapshot.current !== requestSnapshot
          && (latestSnapshotKey.current !== requestSnapshotKey || hasUnlistedLoadedMessage)
        ) {
          setRefreshTick((value) => value + 1);
        }
      });
  }, [ownerKey, threadId]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    const changed = lastSnapshot.current !== snapshot;
    const settingsChanged = lastSnapshot.current?.settings?.revision !== snapshot.settings?.revision;
    lastSnapshot.current = snapshot;
    const hasUnlistedThreadMessage = thread.messages.some(item => item.threadId === threadId
      && !snapshot.messages.some(snapshotItem => snapshotItem.id === item.id));
    if (changed && (failed.current || (hasUnlistedThreadMessage && !settingsChanged))) load();
  }, [load, snapshot, refreshTick, thread, threadId]);

  useEffect(() => { load(); }, [load, snapshotKey]);
  useEffect(() => {
    if (refreshTick > 0) load();
  }, [load, refreshTick]);

  if (!thread.messages.some(item => item.id === message.id)) return { messages: [message], people: thread.people };
  const recalled = new Map(snapshot.messages.filter(item => item.threadId === message.threadId && item.recalled)
    .map(item => [item.id, item]));
  return { messages: thread.messages.map(item => recalled.get(item.id) ?? item), people: thread.people };
}

function MessageDetail({ entry, snapshot }: { entry: Extract<PeerInboxEntry, { kind: 'message' }>; snapshot: PeerInboxSnapshot }) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { act } = usePeerInbox();
  const devices = useDeviceLinkDeviceList();
  const [busy, setBusy] = useState<'handle' | 'handleHere' | 'mark' | null>(null);
  const { message, status, person } = entry;
  const { messages: threadMessages, people: threadPeople } = useThread(message, snapshot);
  const own = snapshot.preferences.people[person.id]?.arrival ?? 'default';
  const routing = resolveMessageDevice(message, snapshot, t, devices);
  const taskId = snapshot.sessions[message.id];
  const run = async (kind: 'handle' | 'handleHere' | 'mark', action: Parameters<typeof act>[0]) => {
    setBusy(kind);
    const result = await act(action);
    setBusy(null);
    if (!result.ok) reportPeerInboxError(t, result.code);
  };
  const open = message.state === 'new' && !message.recalled;
  const working = status === 'working';
  return (
    <>
      <DetailHeader
        entry={entry}
        trailing={(
          <div className="flex shrink-0 items-center gap-1 text-12 text-[var(--text-secondary)]">
            <span>{t('peerInbox.arrival.label')}</span>
            <PeerInboxArrivalSelect
              value={own}
              personDefault={snapshot.preferences.arrival}
              onChange={value => void patchPeerInboxPreferences(t, {
                person: { id: person.id, arrival: value === 'default' ? null : value as PeerInboxArrival },
              })}
            />
          </div>
        )}
      />
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="flex max-w-[680px] flex-col gap-5">
          {threadMessages.map((item) => {
            const mine = item.fromId !== person.id;
            const author = mine
              ? t('peerInbox.detail.mine')
              : peerInboxDisplayName(threadPeople[item.fromId] ?? peerInboxPerson(snapshot, item.fromId));
            return (
              <article key={item.id} className="flex flex-col gap-1">
                <div className="flex items-baseline gap-2 text-12 text-[var(--text-secondary)]">
                  <span className="font-medium">{author}</span>
                  <span className="tabular-nums text-[var(--text-tertiary)]">{formatPeerInboxClock(item.createdAt, i18n.language)}</span>
                </div>
                {item.recalled ? (
                  <p className="text-13 leading-[1.54] text-[var(--text-secondary)]">{t('peerInbox.detail.recalled')}</p>
                ) : (
                  <p className="select-text whitespace-pre-wrap text-14 leading-[1.57] text-[var(--text-primary)] [overflow-wrap:anywhere]">
                    {item.text}
                  </p>
                )}
              </article>
            );
          })}
          <p className="flex items-center gap-1.5 text-12 leading-[1.5] text-[var(--text-secondary)]">
            {WAITING_ON_USER.has(status) && <AttentionDot tone="info" size={5} />}
            <span>
              {statusText(t, status, routing.handlesHere, routing.deviceLabel)}
              {status === 'ask' && ` · ${t(`peerInbox.note.${snapshot.preferences.receiveMode}`, { name: peerInboxDisplayName(person) })}`}
            </span>
          </p>
        </div>
      </div>
      <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border-default)] px-4 py-3">
        {open ? (
          <>
            <Button
              variant="secondary"
              tone="quiet"
              loading={busy === 'mark'}
              disabled={busy !== null}
              onClick={() => void run('mark', { kind: 'mark', messageId: message.id, state: 'handled' })}
            >
              {t('peerInbox.detail.markDone')}
            </Button>
            {!routing.handlesHere && !working && routing.thisDeviceId && (
              <Button
                variant="secondary"
                loading={busy === 'handleHere'}
                disabled={busy !== null}
                onClick={() => void run('handleHere', { kind: 'handle', messageId: message.id, here: true })}
              >
                {t('peerInbox.detail.handleHere')}
              </Button>
            )}
            <Button
              variant="cta"
              loading={busy === 'handle'}
              disabled={busy !== null || working || status === 'requested'}
              onClick={() => void run('handle', { kind: 'handle', messageId: message.id })}
            >
              {routing.handlesHere
                ? t('peerInbox.detail.handle')
                : t('peerInbox.detail.handleOn', { device: routing.deviceLabel })}
            </Button>
          </>
        ) : (
          <>
            {!message.recalled && (
              <Button
                variant="secondary"
                tone="quiet"
                loading={busy === 'mark'}
                disabled={busy !== null}
                onClick={() => void run('mark', { kind: 'mark', messageId: message.id, state: 'new' })}
              >
                {t('peerInbox.detail.markOpen')}
              </Button>
            )}
            {taskId && (
              <Button variant="secondary" onClick={() => navigate(`/cc-agent/${taskId}`)}>
                {t('peerInbox.detail.openTask')}
              </Button>
            )}
          </>
        )}
        {open && taskId && working && (
          <Button variant="secondary" onClick={() => navigate(`/cc-agent/${taskId}`)}>
            {t('peerInbox.detail.openTask')}
          </Button>
        )}
      </footer>
    </>
  );
}

function RequestDetail({ entry }: { entry: Extract<PeerInboxEntry, { kind: 'request' }> }) {
  const { t } = useTranslation();
  const { act } = usePeerInbox();
  const [busy, setBusy] = useState<boolean | null>(null);
  const decide = async (accept: boolean) => {
    setBusy(accept);
    const result = await act({ kind: 'decideContact', actorId: entry.person.id, accept });
    setBusy(null);
    if (!result.ok) reportPeerInboxError(t, result.code);
  };
  return (
    <>
      <DetailHeader entry={entry} />
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <p className="max-w-[560px] text-14 leading-[1.57] text-[var(--text-primary)] [text-wrap:pretty]">
          {t('peerInbox.request.body', { name: peerInboxDisplayName(entry.person) })}
        </p>
      </div>
      <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border-default)] px-4 py-3">
        <Button variant="secondary" tone="quiet" loading={busy === false} disabled={busy !== null} onClick={() => void decide(false)}>
          {t('peerInbox.request.decline')}
        </Button>
        <Button variant="cta" loading={busy === true} disabled={busy !== null} onClick={() => void decide(true)}>
          {t('peerInbox.request.accept')}
        </Button>
      </footer>
    </>
  );
}
