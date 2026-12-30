import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ReviewFeedback } from '@cindy/plugin-protocol';
import type { PluginReviewTarget } from '../../shared/pluginMarket';
import type { PluginReviewUpdate } from '../../shared/pluginContributions';
import { useWindowShown } from '@/hooks/useWindowVisible';
import { useAuth } from './AuthContext';
import { computeExponentialBackoffMs } from './localPrRefsScheduler';

const POLL_INTERVAL_MS = 60_000;
const FEEDBACK_BACKOFF_MAX_MS = 15 * 60_000;
const empty: PluginReviewUpdate[] = [];
const noFeedback: ReviewFeedback[] = [];
const PluginReviewUpdatesContext = createContext<{
  updates: PluginReviewUpdate[];
  feedback: ReviewFeedback[];
  feedbackReady: boolean;
  readFeedback: (pluginId: string, kind: 'review' | 'reply', target?: PluginReviewTarget | null) => Promise<void>;
  teamChangeToken: string | null;
  refresh: () => Promise<void>;
  markRead: (pluginId: string, key: string) => Promise<void>;
}>({
  updates: empty, feedback: noFeedback, feedbackReady: true, readFeedback: async () => {},
  teamChangeToken: null,
  refresh: async () => {},
  markRead: async () => {},
});
export const usePluginReviewUpdates = () => useContext(PluginReviewUpdatesContext);

export function PluginReviewUpdatesProvider({ children }: { children: ReactNode }) {
  const { dataOwnerId, dataOwnerGeneration, user, mode } = useAuth();
  const owner = JSON.stringify([dataOwnerId, dataOwnerGeneration, user?.id, mode]);
  const contributor = mode === 'cloud' && (user?.membershipKind === 'personal' || user?.membershipKind === 'org');
  const current = useRef(owner);
  current.current = owner;
  const [snapshot, setSnapshot] = useState<{
    owner: string; publicUpdates: PluginReviewUpdate[]; teamUpdates: PluginReviewUpdate[]; teamChangeToken: string | null;
  }>({ owner, publicUpdates: empty, teamUpdates: empty, teamChangeToken: null });
  const lifecycle = useRef(0);
  const pending = useRef<Record<'public' | 'team', { owner: string; task: Promise<void> } | null>>({ public: null, team: null });
  const marking = useRef(new Set<string>());
  const acknowledged = useRef({ owner, keys: new Set<string>() });
  const organization = user?.membershipKind === 'org';
  const readSlice = useCallback((
    slice: 'public' | 'team',
    read: () => Promise<{ updates: PluginReviewUpdate[]; changeToken?: string | null }>,
  ) => {
    if (pending.current[slice]?.owner === owner) return pending.current[slice]!.task;
    const generation = lifecycle.current;
    const task = (async () => {
      try {
        const { updates, changeToken = null } = await read();
        if (current.current !== owner || lifecycle.current !== generation) return;
        const visible = updates.map(item => acknowledged.current.owner === owner && acknowledged.current.keys.has(item.key)
          ? { ...item, unread: false } : item);
        setSnapshot(previous => {
          const base = previous.owner === owner ? previous : { owner, publicUpdates: empty, teamUpdates: empty, teamChangeToken: null };
          return slice === 'public' ? { ...base, publicUpdates: visible } : { ...base, teamUpdates: visible, teamChangeToken: changeToken };
        });
      } catch { }
    })();
    pending.current[slice] = { owner, task };
    return task.finally(() => { if (pending.current[slice]?.task === task) pending.current[slice] = null; });
  }, [owner]);
  const [inbox, setInbox] = useState({ owner, items: noFeedback, ready: false });
  const inboxRef = useRef(inbox);
  inboxRef.current = inbox;
  const inboxStamp = useRef('-');
  const notices = useRef<{ owner: string; task: Promise<void> } | null>(null);
  const marked = useRef(new Set<string>());
  const feedbackRetry = useRef({ failures: 0, at: 0 });
  const loadFeedback = useCallback((force: boolean) => {
    if (notices.current?.owner === owner) return notices.current.task;
    const startedAt = Date.now();
    if (!force && startedAt < feedbackRetry.current.at) return;
    const query = window.electronAPI.pluginMarket?.feedback;
    if (!query) {
      setInbox(prev => prev.owner === owner && prev.ready ? prev : { owner, items: prev.owner === owner ? prev.items : noFeedback, ready: true });
      return;
    }
    const generation = lifecycle.current;
    const task = query(null, [], { watch: inboxStamp.current }).then(items => {
      if (current.current !== owner || generation !== lifecycle.current) return;
      feedbackRetry.current = { failures: 0, at: 0 };
      if (!items) {
        setInbox(prev => prev.owner === owner && prev.ready ? prev : { owner, items: prev.owner === owner ? prev.items : noFeedback, ready: true });
        return;
      }
      inboxStamp.current = items[0]?.stamp ?? '-';
      const present = new Set(items.map(item => item.revision));
      for (const key of marked.current) if (!present.has(key)) marked.current.delete(key);
      setInbox({ owner, items: items.filter(item => !marked.current.has(item.revision)), ready: true });
    }).catch(() => {
      if (current.current !== owner || generation !== lifecycle.current) return;
      const failures = feedbackRetry.current.failures + 1;
      feedbackRetry.current = {
        failures, at: startedAt + computeExponentialBackoffMs(failures, POLL_INTERVAL_MS, FEEDBACK_BACKOFF_MAX_MS),
      };
      setInbox(prev => prev.owner === owner && prev.ready ? prev : { owner, items: prev.owner === owner ? prev.items : noFeedback, ready: true });
    }).finally(() => {
      if (notices.current?.task === task) notices.current = null;
    });
    notices.current = { owner, task };
    return task;
  }, [owner]);
  const readFeedback = useCallback(async (pluginId: string, kind: 'review' | 'reply', target?: PluginReviewTarget | null) => {
    if (current.current !== owner) return;
    const matching = inboxRef.current.owner === owner
      ? inboxRef.current.items.filter(item => item.pluginId === pluginId && item.kind === kind)
      : noFeedback;
    if (!matching.length) return;
    const request = JSON.stringify([owner, pluginId, kind]);
    if (marking.current.has(request)) return;
    marking.current.add(request);
    const revisions = matching.map(item => item.revision);
    for (const rev of revisions) marked.current.add(rev);
    setInbox(prev => prev.owner === owner
      ? { ...prev, items: prev.items.filter(n => !(n.pluginId === pluginId && n.kind === kind)) } : prev);
    const restore = () => {
      if (current.current !== owner) return;
      for (const rev of revisions) marked.current.delete(rev);
      inboxStamp.current = '-';
      setInbox(prev => {
        if (prev.owner !== owner) return prev;
        const present = new Set(prev.items.map(item => `${item.pluginId}:${item.kind}:${item.revision}`));
        const missing = matching.filter(item => !present.has(`${item.pluginId}:${item.kind}:${item.revision}`));
        return missing.length ? { ...prev, items: [...missing, ...prev.items] } : prev;
      });
    };
    try {
      const ok = await window.electronAPI.pluginMarket.writeFeedback(target ?? null, { action: 'read', pluginId, kind });
      if (!ok) restore();
    } catch {
      restore();
    } finally { marking.current.delete(request); }
  }, [owner]);
  const shown = useWindowShown();
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const load = useCallback(async (force: boolean) => {
    if (!contributor || document.visibilityState !== 'visible' || !shownRef.current) return;
    const team = organization ? window.electronAPI.pluginAuthor?.reviewUpdates : undefined;
    await Promise.all([
      loadFeedback(force),
      readSlice('public', async () => ({ updates: await window.electronAPI.pluginContributions.reviewUpdates() })),
      ...(team ? [readSlice('team', () => team())] : []),
    ]);
  }, [contributor, organization, readSlice, loadFeedback]);
  const refresh = useCallback(() => load(true), [load]);
  const markRead = useCallback(async (pluginId: string, key: string) => {
    const request = JSON.stringify([owner, pluginId, key]);
    if (!contributor || marking.current.has(request)) return;
    marking.current.add(request);
    const generation = lifecycle.current;
    try {
      await window.electronAPI.pluginContributions.markReviewRead(pluginId, key);
      if (current.current !== owner || lifecycle.current !== generation) return;
      if (acknowledged.current.owner !== owner) acknowledged.current = { owner, keys: new Set() };
      acknowledged.current.keys.add(key);
      const clear = (items: PluginReviewUpdate[]) =>
        items.map(item => item.pluginId === pluginId && item.key === key ? { ...item, unread: false } : item);
      setSnapshot(previous => previous.owner !== owner ? previous : {
        ...previous, publicUpdates: clear(previous.publicUpdates), teamUpdates: clear(previous.teamUpdates),
      });
    } catch { }
    finally { marking.current.delete(request); }
  }, [owner, contributor]);
  useEffect(() => {
    lifecycle.current++;
    notices.current = null;
    feedbackRetry.current = { failures: 0, at: 0 };
    inboxStamp.current = '-';
    marked.current.clear();
    setInbox({ owner, items: noFeedback, ready: false });
    pending.current = { public: null, team: null };
    void load(false);
    const sync = () => { void load(false); };
    const reconnect = () => {
      feedbackRetry.current = { failures: 0, at: 0 };
      void load(false);
    };
    const timer = window.setInterval(sync, POLL_INTERVAL_MS);
    window.addEventListener('focus', sync);
    window.addEventListener('online', reconnect);
    document.addEventListener('visibilitychange', sync);
    return () => {
      lifecycle.current++;
      window.clearInterval(timer);
      window.removeEventListener('focus', sync);
      window.removeEventListener('online', reconnect);
      document.removeEventListener('visibilitychange', sync);
    };
  }, [load, owner]);
  useEffect(() => {
    if (shown) void load(false);
  }, [shown, load]);
  const updates = useMemo(() => contributor && snapshot.owner === owner
    ? organization ? [...snapshot.publicUpdates, ...snapshot.teamUpdates] : snapshot.publicUpdates
    : empty, [contributor, organization, snapshot, owner]);
  const teamChangeToken = contributor && organization && snapshot.owner === owner ? snapshot.teamChangeToken : null;
  const feedback = contributor && inbox.owner === owner ? inbox.items : noFeedback;
  const feedbackReady = !contributor || (inbox.owner === owner && inbox.ready);
  const contextValue = useMemo(
    () => ({ updates, teamChangeToken, refresh, markRead, feedback, feedbackReady, readFeedback }),
    [updates, teamChangeToken, refresh, markRead, feedback, feedbackReady, readFeedback],
  );
  return <PluginReviewUpdatesContext.Provider value={contextValue}>
    {children}
  </PluginReviewUpdatesContext.Provider>;
}
