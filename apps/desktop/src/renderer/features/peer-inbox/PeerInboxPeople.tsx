import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, UserPlus } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import type { PeerInboxArrival, PeerInboxPerson, PeerInboxSnapshot } from '@/../shared/peerInbox';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { ChromeIconButton } from '@/components/title-bar/ChromeIconButton';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SearchInput } from '@/components/ui/search-input';
import { toast } from '@/components/ui/toast';
import { resolveContextualDialogueTarget } from '@/features/cc-agent/lib/newTaskEntry';
import { makeProjectNewMakerRouteState } from '@/features/cc-agent/lib/newMakerRouteState';
import { getDraft as getWorkspaceDraft } from '@/state/newMakerDraft';
import { ShareAvatar } from '@/features/provider-share/ShareAvatar';
import {
  clearComposerVoiceDictation,
  draftHasContent,
  flushDraft,
  getDraft,
  plainTextToTiptapDoc,
  saveDraft,
  tiptapDocHasContent,
} from '@/lib/composerDraftStore';
import { cn } from '@/lib/utils';

import { patchPeerInboxPreferences, PeerInboxArrivalSelect, reportPeerInboxError } from './PeerInboxSettings';
import {
  formatPeerInboxClock,
  parsePeerInboxCardToken,
  peerInboxDisplayName,
  peerInboxPersonLine,
} from './peerInboxView';
import { runPeerInboxAction } from './usePeerInbox';

type Listed = PeerInboxPerson & { receiving: boolean; relation?: 'accepted' | 'outgoing' | 'incoming' };
type CardRelation = 'self' | 'colleague' | 'accepted' | 'outgoing' | 'incoming' | 'none';

const SEARCH_DELAY_MS = 250;

function useColleagues(query: string): Listed[] {
  const [colleagues, setColleagues] = useState<Listed[]>([]);
  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      void runPeerInboxAction<Listed[]>({ kind: 'searchColleagues', query }).then((result) => {
        if (active) setColleagues(result.ok && Array.isArray(result.data) ? result.data : []);
      });
    }, SEARCH_DELAY_MS);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [query]);
  return colleagues;
}

export function PeerInboxPeople({ snapshot, onBack }: { snapshot: PeerInboxSnapshot; onBack(): void }) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const colleagues = useColleagues(query.trim());
  useEffect(() => { void runPeerInboxAction({ kind: 'refresh' }); }, []);
  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const match = (person: PeerInboxPerson) => !needle
      || [person.name, person.enterpriseName, person.department].some(value => value?.toLowerCase().includes(needle));
    const friends = snapshot.contacts.filter(contact => contact.relation === 'accepted' && match(contact));
    const pending = snapshot.contacts.filter(contact => contact.relation === 'outgoing' && match(contact));
    const known = new Set(friends.map(person => person.id));
    return [
      { key: 'friends', people: friends as Listed[] },
      { key: 'pending', people: pending as Listed[] },
      { key: 'colleagues', people: colleagues.filter(person => !known.has(person.id)) },
    ].filter(group => group.people.length > 0);
  }, [colleagues, query, snapshot.contacts]);
  const everyone = groups.flatMap(group => group.people);
  const selected = everyone.find(person => person.id === selectedId) ?? everyone[0] ?? null;

  return (
    <div className="flex min-h-0 flex-1">
      <section className="flex w-[300px] shrink-0 flex-col border-r border-[var(--border-default)]">
        <header className="flex shrink-0 items-center gap-1 pb-2 pl-2 pr-2 pt-8">
          <ChromeIconButton
            aria-label={t('peerInbox.people.back')}
            tooltipSide="bottom"
            className="relative z-page-float"
            style={WINDOW_NO_DRAG_STYLE}
            onClick={onBack}
          >
            <ArrowLeft size={15} aria-hidden="true" />
          </ChromeIconButton>
          <h1 className="min-w-0 flex-1 truncate text-15 font-medium text-[var(--text-primary)]">{t('peerInbox.people.title')}</h1>
          <AddPerson />
        </header>
        <div className="shrink-0 px-3 pb-2">
          <SearchInput
            value={query}
            placeholder={t('peerInbox.people.search')}
            ariaLabel={t('peerInbox.people.search')}
            onChange={setQuery}
            onClear={() => setQuery('')}
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
          {groups.length === 0 ? (
            <div className="flex flex-col gap-1 px-2 pt-10 text-center">
              <p className="text-13 font-medium text-[var(--text-primary)]">{t('peerInbox.people.emptyTitle')}</p>
              <p className="text-12 leading-[1.5] text-[var(--text-secondary)] [text-wrap:pretty]">{t('peerInbox.people.emptyHint')}</p>
            </div>
          ) : groups.map(group => (
            <div key={group.key} className="flex flex-col">
              <div className="px-2 pb-1 pt-3 text-12 text-[var(--text-secondary)]">{t(`peerInbox.people.${group.key}`)}</div>
              {group.people.map((person) => {
                const name = peerInboxDisplayName(person);
                const line = peerInboxPersonLine(person);
                return (
                  <button
                    key={person.id}
                    type="button"
                    aria-current={selected?.id === person.id}
                    onClick={() => setSelectedId(person.id)}
                    className={cn(
                      'flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors',
                      'hover:bg-[var(--surface-hover)] aria-[current=true]:bg-[var(--surface-hover)]',
                      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                    )}
                  >
                    <ShareAvatar displayName={name} avatarUrl={person.avatar} size="sm" />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-13 font-medium leading-[1.43] text-[var(--text-primary)]">{name}</span>
                      {line && <span className="truncate text-12 leading-[1.43] text-[var(--text-secondary)]">{line}</span>}
                    </span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </section>
      <section className="flex min-w-0 flex-1 flex-col">
        {selected && <PersonDetail key={selected.id} person={selected} snapshot={snapshot} />}
      </section>
    </div>
  );
}

function PersonDetail({ person, snapshot }: { person: Listed; snapshot: PeerInboxSnapshot }) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const [removing, setRemoving] = useState(false);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  useEffect(() => {
    if (!confirmingRemove) return;
    const timer = window.setTimeout(() => setConfirmingRemove(false), 4000);
    return () => window.clearTimeout(timer);
  }, [confirmingRemove]);
  const name = peerInboxDisplayName(person);
  const line = peerInboxPersonLine(person);
  const own = snapshot.preferences.people[person.id]?.arrival ?? 'default';
  const recent = snapshot.messages.filter(message => message.fromId === person.id || message.toId === person.id).slice(0, 20);
  const reachable = person.relation !== 'outgoing' && person.receiving;
  const startMessage = () => {
    const target = resolveContextualDialogueTarget();
    flushDraft(target.draftKey);
    const existing = getDraft(target.draftKey);
    const added = plainTextToTiptapDoc(t('peerInbox.people.sendDraft', { name }));
    if (existing && draftHasContent(existing)) {
      const existingContent = tiptapDocHasContent(existing.text) ? existing.text?.content ?? [] : [];
      if (existingContent.length === 0) clearComposerVoiceDictation(target.draftKey);
      saveDraft(target.draftKey, {
        ...existing,
        text: existingContent.length > 0
          ? { ...added, content: [...(added.content ?? []), ...existingContent] }
          : added,
        focusAtEnd: true,
      });
      const workspaceDraft = getWorkspaceDraft();
      const sshHostId =
        target.deviceId === null &&
        (workspaceDraft.deviceLinkDeviceId ?? null) === null &&
        typeof workspaceDraft.remoteHostId === 'string' &&
        workspaceDraft.remoteHostId.trim().length > 0
          ? workspaceDraft.remoteHostId.trim()
          : null;
      const sshWorkingDir =
        sshHostId &&
        typeof workspaceDraft.workingDir === 'string' &&
        workspaceDraft.workingDir.trim().length > 0
          ? workspaceDraft.workingDir
          : null;
      navigate('/cc-agent/new', {
        state: sshHostId && sshWorkingDir
          ? makeProjectNewMakerRouteState({
              deviceId: null,
              remoteHostId: sshHostId,
              workingDir: sshWorkingDir,
              preserveWorkspaceIfSameDevice: true,
              rememberDeviceWorkspace: false,
            })
          : resolveContextualDialogueTarget({ preserveWorkspaceIfSameDevice: true }).routeState,
      });
      return;
    }
    clearComposerVoiceDictation(target.draftKey);
    saveDraft(target.draftKey, { text: added, attachments: [], focusAtEnd: true });
    navigate('/cc-agent/new', { state: target.routeState });
  };
  const remove = async () => {
    if (!confirmingRemove) {
      setConfirmingRemove(true);
      return;
    }
    setConfirmingRemove(false);
    setRemoving(true);
    const result = await runPeerInboxAction({ kind: 'removeContact', actorId: person.id });
    setRemoving(false);
    if (!result.ok) reportPeerInboxError(t, result.code);
  };
  return (
    <>
      <header className="flex shrink-0 items-center gap-3 border-b border-[var(--border-default)] pb-3 pl-6 pr-4 pt-8">
        <ShareAvatar displayName={name} avatarUrl={person.avatar} size="md" />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-13 font-medium leading-[1.43] text-[var(--text-primary)]">{name}</span>
          <span className="truncate text-12 leading-[1.43] text-[var(--text-secondary)]">
            {[line, t(person.relation === 'outgoing'
              ? 'peerInbox.people.pending'
              : person.receiving ? 'peerInbox.people.receiving' : 'peerInbox.people.notReceiving')].filter(Boolean).join(' · ')}
          </span>
        </div>
        {person.relation !== 'outgoing' && (
          <div
            className="relative z-page-float flex shrink-0 items-center gap-1 text-12 text-[var(--text-secondary)]"
            style={WINDOW_NO_DRAG_STYLE}
          >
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
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="flex max-w-[680px] flex-col gap-3">
          <h2 className="text-12 text-[var(--text-secondary)]">{t('peerInbox.people.recent')}</h2>
          {recent.length === 0 ? (
            <p className="text-13 leading-[1.54] text-[var(--text-secondary)]">{t('peerInbox.people.noRecent')}</p>
          ) : recent.map(message => (
            <article key={message.id} className="flex flex-col gap-0.5">
              <div className="flex items-baseline gap-2 text-12 text-[var(--text-secondary)]">
                <span className="font-medium">{message.fromId === person.id ? name : t('peerInbox.detail.mine')}</span>
                <span className="tabular-nums text-[var(--text-tertiary)]">{formatPeerInboxClock(message.createdAt, i18n.language)}</span>
              </div>
              <p className="line-clamp-3 select-text whitespace-pre-wrap text-13 leading-[1.54] text-[var(--text-primary)] [overflow-wrap:anywhere]">
                {message.recalled ? t('peerInbox.detail.recalled') : message.text}
              </p>
            </article>
          ))}
        </div>
      </div>
      <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border-default)] px-4 py-3">
        {person.relation === 'accepted' && (
          <Button variant="secondary" tone="danger" loading={removing} onClick={() => void remove()}>
            {t(confirmingRemove ? 'peerInbox.people.removeConfirm' : 'peerInbox.people.remove')}
          </Button>
        )}
        <Button variant="cta" disabled={!reachable} onClick={startMessage}>
          {t('peerInbox.people.send')}
        </Button>
      </footer>
    </>
  );
}

function AddPerson() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState<string | null>(null);
  const [cardBusy, setCardBusy] = useState(false);
  const [cardError, setCardError] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{ token: string; person: PeerInboxPerson & { relation: CardRelation } } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const codeRef = useRef<string | null>(null);
  const cardBusyRef = useRef(false);
  const cardRequestRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadCard = useCallback(() => {
    if (cardBusyRef.current || codeRef.current) return;
    const requestId = ++cardRequestRef.current;
    cardBusyRef.current = true;
    setCardBusy(true);
    setCardError(null);
    void runPeerInboxAction<{ token: string }>({ kind: 'card' }).then((result) => {
      if (!mountedRef.current || requestId !== cardRequestRef.current) return;
      if (result.ok) {
        codeRef.current = result.data.token;
        setCode(result.data.token);
      } else {
        setCardError(result.code);
      }
    }).finally(() => {
      if (!mountedRef.current || requestId !== cardRequestRef.current) return;
      cardBusyRef.current = false;
      setCardBusy(false);
    });
  }, []);

  useEffect(() => {
    if (open && !code) loadCard();
  }, [code, loadCard, open]);

  const token = parsePeerInboxCardToken(input);
  const found = preview?.token === token ? preview.person : null;
  const find = async () => {
    if (!token || busy) return;
    setBusy(true);
    setPreview(null);
    setNote(null);
    const result = await runPeerInboxAction<PeerInboxPerson & { relation: CardRelation }>({ kind: 'previewCard', token });
    setBusy(false);
    if (result.ok) setPreview({ token, person: result.data });
    else {
      setNote(result.code === 'NOT_FOUND' ? t('peerInbox.add.notFound') : t(`peerInbox.error.${result.code}`));
    }
  };
  const request = async () => {
    if (!preview || preview.token !== token || preview.person.relation !== 'none' || busy) return;
    setBusy(true);
    const result = await runPeerInboxAction({ kind: 'requestContact', token: preview.token });
    setBusy(false);
    if (!result.ok) {
      reportPeerInboxError(t, result.code);
      return;
    }
    setPreview(null);
    setInput('');
    setNote(t('peerInbox.add.requested'));
  };
  const copy = async () => {
    if (!code) return;
    await navigator.clipboard.writeText(code).then(() => toast.success(t('peerInbox.add.copied'))).catch(() => undefined);
  };
  const foundNote = found && found.relation !== 'none'
    ? t(found.relation === 'self'
      ? 'peerInbox.add.self'
      : found.relation === 'outgoing'
        ? 'peerInbox.add.requested'
        : found.relation === 'incoming' ? 'peerInbox.add.incoming' : 'peerInbox.add.already')
    : null;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <ChromeIconButton
          aria-label={t('peerInbox.people.add')}
          tooltipSide="bottom"
          className="relative z-page-float"
          style={WINDOW_NO_DRAG_STYLE}
        >
          <UserPlus size={15} aria-hidden="true" />
        </ChromeIconButton>
      </PopoverTrigger>
      <PopoverContent align="start" className="flex w-[320px] flex-col gap-3 p-4">
        <div className="flex flex-col gap-1.5">
          <span className="text-12 text-[var(--text-secondary)]">{t('peerInbox.add.myCode')}</span>
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 select-text truncate rounded-lg bg-[var(--surface-chip)] px-3 py-1.5 font-mono text-13 text-[var(--text-primary)]">
              {code ?? ' '}
            </span>
            <Button variant="secondary" disabled={!code} onClick={() => void copy()}>{t('peerInbox.add.copy')}</Button>
          </div>
          {cardError && (
            <div className="flex items-center gap-2">
              <p className="min-w-0 flex-1 text-12 leading-[1.5] text-[var(--text-secondary)]">
                {t(`peerInbox.error.${cardError}`)}
              </p>
              <Button
                variant="secondary"
                size="xs"
                compact
                loading={cardBusy}
                disabled={cardBusy}
                onClick={loadCard}
              >
                {t('commonUi.retry')}
              </Button>
            </div>
          )}
          <p className="text-12 leading-[1.5] text-[var(--text-secondary)] [text-wrap:pretty]">{t('peerInbox.add.hint')}</p>
        </div>
        <div className="flex flex-col gap-1.5 border-t border-[var(--border-default)] pt-3">
          <span className="text-12 text-[var(--text-secondary)]">{t('peerInbox.add.theirCode')}</span>
          <div className="flex items-center gap-2">
            <Input
              size="md"
              mono
              value={input}
              disabled={busy}
              ariaLabel={t('peerInbox.add.theirCode')}
              className="min-w-0 flex-1"
              onChange={(value) => {
                setInput(value);
                setPreview(null);
                setNote(null);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void find();
              }}
            />
            <Button variant="secondary" loading={busy && !found} disabled={!token || busy} onClick={() => void find()}>
              {t('peerInbox.add.find')}
            </Button>
          </div>
          {found && (
            <div className="flex items-center gap-2.5 pt-1">
              <ShareAvatar displayName={peerInboxDisplayName(found)} avatarUrl={found.avatar} size="sm" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-13 font-medium leading-[1.43] text-[var(--text-primary)]">{peerInboxDisplayName(found)}</span>
                {(foundNote || peerInboxPersonLine(found)) && (
                  <span
                    className={cn(
                      'text-12 leading-[1.43] text-[var(--text-secondary)]',
                      found?.relation === 'incoming'
                        ? 'whitespace-normal [overflow-wrap:anywhere]'
                        : 'truncate',
                    )}
                  >
                    {foundNote ?? peerInboxPersonLine(found)}
                  </span>
                )}
              </span>
              {found.relation === 'none' && (
                <Button variant="cta" loading={busy} onClick={() => void request()}>{t('peerInbox.add.request')}</Button>
              )}
            </div>
          )}
          {note && <p className="text-12 leading-[1.5] text-[var(--text-secondary)]">{note}</p>}
        </div>
      </PopoverContent>
    </Popover>
  );
}
