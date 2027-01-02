import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AppState, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { SubagentChildRun, SubagentRunDetail, SubagentTranscriptEntry, SubagentTranscriptPageResponse } from '@cindy/maker-shared/subagent-workspace';
import { isRemoteSubagentControlUpdateRequired, remoteSubagentStopFailureKind } from '@cindy/maker-shared/agent-task';
import { Text, TextInput } from '@/components/AppText';
import { ErrorNotice } from '@/components/ErrorNotice';
import { MainWindowActionButton, MainWindowOptionButton } from '@/components/MobilePrimitives';
import { useAuth } from '@/auth/AuthContext';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import {
  controlPiSubagent,
  piSubagentAvailableActions,
  readSubagentDetail,
  subagentActivityLabelKey,
  type PiSubagentControlAction,
  type SubagentDetailTarget,
} from '@/device-link/piSubagentControl';
import { fontWeight, lineHeight, radius, spacing, typeScale, useThemedStyles, type ThemeColors } from '@/theme';
import { coldStartRelayKey } from './mobileColdStartCache';
import { SubagentConversation } from './SubagentConversation';
import { CompanionSheet } from './CompanionSheet';

const POLL_MS = 1_000;
const MAX_SUBAGENT_SHEET_CACHE = 32;
const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'stopped']);

interface SubagentPosition {
  run: string;
  cursor?: string;
  revision?: string;
  finished?: number | string;
}

interface CachedSubagentSheetEntry {
  run: SubagentRunDetail;
  entries: SubagentTranscriptEntry[];
  hasMore: boolean;
  position: SubagentPosition | null;
}

interface SubagentSheetCacheScope {
  owner: MobileAuthOwnerGeneration;
  relayKey: string;
  relayGeneration: number;
}

const subagentSheetCache = new Map<string, CachedSubagentSheetEntry>();

export function clearPiSubagentSheetCache(): void {
  subagentSheetCache.clear();
}

function captureSubagentCacheScope(): SubagentSheetCacheScope | null {
  const owner = getMobileAuthOwner();
  if (owner.switching || !owner.accountKey.trim()) return null;
  return {
    owner,
    relayKey: coldStartRelayKey(getActiveSelfHostedRelay()),
    relayGeneration: getSelfHostedRelayRouteGeneration(),
  };
}

function isSubagentCacheScopeCurrent(scope: SubagentSheetCacheScope | null): scope is SubagentSheetCacheScope {
  if (!scope) return false;
  return (
    isMobileAuthOwnerCurrent(scope.owner)
    && coldStartRelayKey(getActiveSelfHostedRelay()) === scope.relayKey
    && getSelfHostedRelayRouteGeneration() === scope.relayGeneration
  );
}

function subagentCacheKey(
  scope: SubagentSheetCacheScope,
  accountGeneration: number,
  target: SubagentDetailTarget,
): string {
  return JSON.stringify([
    scope.owner.accountKey,
    scope.owner.generation,
    scope.relayKey,
    scope.relayGeneration,
    accountGeneration,
    target.deviceId,
    target.sessionId,
    target.provider,
    target.runIdOrAlias,
  ]);
}

function getCachedSubagentEntry(
  accountGeneration: number,
  target: SubagentDetailTarget,
): CachedSubagentSheetEntry | null {
  const scope = captureSubagentCacheScope();
  if (!scope) return null;
  const key = subagentCacheKey(scope, accountGeneration, target);
  const entry = subagentSheetCache.get(key);
  if (!entry) return null;
  subagentSheetCache.delete(key);
  subagentSheetCache.set(key, entry);
  return entry;
}

function putCachedSubagentEntry(
  scope: SubagentSheetCacheScope | null,
  accountGeneration: number,
  target: SubagentDetailTarget,
  entry: CachedSubagentSheetEntry,
): void {
  if (!isSubagentCacheScopeCurrent(scope)) return;
  const key = subagentCacheKey(scope, accountGeneration, target);
  subagentSheetCache.delete(key);
  subagentSheetCache.set(key, {
    run: entry.run,
    entries: [...entry.entries],
    hasMore: entry.hasMore,
    position: entry.position ? { ...entry.position } : null,
  });
  while (subagentSheetCache.size > MAX_SUBAGENT_SHEET_CACHE) {
    const oldest = subagentSheetCache.keys().next().value;
    if (oldest === undefined) return;
    subagentSheetCache.delete(oldest);
  }
}

subscribeMobileAuthOwner(() => {
  clearPiSubagentSheetCache();
});

subscribeSelfHostedRelayRoute(() => {
  clearPiSubagentSheetCache();
});

function currentChild(run: SubagentRunDetail, selectedChildId: string | null): SubagentChildRun | undefined {
  const children = run.children ?? [];
  const selected = children.find(child => child.id === selectedChildId || child.identityAliases?.includes(selectedChildId ?? '') === true);
  return selected ?? (children.length === 1 ? children[0] : undefined);
}

export function PiSubagentControlSheet({ target, visible, parentIsPi, onClose, onClosed, renderMessage }: {
  renderMessage?: (text: string, id: string) => React.ReactNode;
  target: SubagentDetailTarget;
  visible: boolean;
  parentIsPi: boolean;
  onClose(): void;
  onClosed(): void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { invoke } = useDeviceLinkActions();
  const { accountGeneration } = useAuth();
  const initialCached = getCachedSubagentEntry(accountGeneration, target);
  const [run, setRun] = useState<SubagentRunDetail | null>(() => initialCached?.run ?? null);
  const [loading, setLoading] = useState(() => !initialCached);
  const [loadError, setLoadError] = useState<'upgrade' | 'failed' | null>(null);
  const [error, setError] = useState<'upgrade' | 'failed' | 'stopUnsupported' | 'stopUnreachable' | null>(null);
  const [busy, setBusy] = useState(false);
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  const [selectedChildId, setSelectedChildId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [entries, setEntries] = useState<SubagentTranscriptEntry[]>(() => initialCached?.entries ?? []);
  const [hasMore, setHasMore] = useState(() => initialCached?.hasMore ?? false);
  const entriesRef = useRef<SubagentTranscriptEntry[]>(entries);
  entriesRef.current = entries;
  const hasMoreRef = useRef(hasMore);
  hasMoreRef.current = hasMore;
  const position = useRef<SubagentPosition | null>(initialCached?.position ? { ...initialCached.position } : null);
  const scope = useRef(0);
  const alive = useRef(false);
  const busyRef = useRef(false);
  const readEpoch = useRef(0);
  const inFlightRead = useRef<{ generation: number; promise: Promise<void> } | null>(null);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => setForeground(state === 'active'));
    return () => subscription.remove();
  }, []);

  const read = useCallback((afterCurrent = false): Promise<void> => {
    const generation = scope.current;
    const isCurrent = () => alive.current && scope.current === generation && AppState.currentState === 'active';
    if (!isCurrent()) return Promise.resolve();
    const active = inFlightRead.current;
    if (active?.generation === generation) {
      return afterCurrent ? active.promise.then(() => isCurrent() ? read(false) : undefined) : active.promise;
    }
    const epoch = readEpoch.current;
    const cacheScope = captureSubagentCacheScope();
    const promise = (async () => {
      try {
        const detail = await readSubagentDetail(invoke, target, () => {
          if (!isCurrent()) throw new Error('Subagent view changed');
        });
        if (!isCurrent() || readEpoch.current !== epoch) return;
        setRun(detail);
        if (!detail?.capabilities.viewFullTranscript) {
          setLoadError(null);
          position.current = null;
          setEntries([]);
          setHasMore(false);
          if (detail) {
            putCachedSubagentEntry(cacheScope, accountGeneration, target, {
              run: detail,
              entries: [],
              hasMore: false,
              position: null,
            });
          }
          return;
        }
        const previous = position.current?.run === detail.id ? position.current : null;
        const revision = detail.transcriptRevision;
        const isTerminal = TERMINAL_RUN_STATUSES.has(detail.status);
        const settled = revision ?? (detail.status !== 'running' ? detail.updatedAt : undefined);
        if (
          previous?.finished !== undefined
          && previous.finished === settled
          && (!isTerminal || revision === undefined || previous.revision === revision || previous.finished === revision)
        ) {
          setLoadError(null);
          putCachedSubagentEntry(cacheScope, accountGeneration, target, {
            run: detail,
            entries: entriesRef.current,
            hasMore: hasMoreRef.current,
            position: previous,
          });
          return;
        }
        const restart = revision !== undefined && previous?.finished !== undefined;
        const cursor = restart ? undefined : previous?.cursor;
        const pageRevision = cursor ? previous?.revision : revision;
        const page = await invoke<SubagentTranscriptPageResponse>(target.deviceId, 'local-db:subagent-runs:transcript', [{
          sessionId: target.sessionId, provider: detail.provider, runIdOrAlias: detail.id, cursor, limit: 25,
        }], { noResultCache: true, preSend: () => {
          if (!isCurrent()) throw new Error('Subagent view changed');
        } });
        if (!isCurrent() || epoch !== readEpoch.current) return;
        setLoadError(null);
        if (page.supported && Array.isArray(page.entries)) {
          const current = entriesRef.current;
          let nextEntries: SubagentTranscriptEntry[];
          if (detail.provider === 'acp' || detail.provider === 'codex') {
            const byId = new Map((cursor ? current : []).map(entry => [entry.id, entry]));
            for (const entry of page.entries) byId.set(entry.id, entry);
            nextEntries = Array.from(byId.values()).sort((a, b) => a.sequence - b.sequence);
          } else if (!cursor) {
            nextEntries = page.entries;
          } else {
            const seen = new Set(current.map(entry => entry.id));
            const added = page.entries.filter(entry => !seen.has(entry.id));
            nextEntries = added.length ? [...current, ...added] : current;
          }
          entriesRef.current = nextEntries;
          setEntries(nextEntries);
          const nextHasMore = Boolean(page.nextCursor);
          setHasMore(nextHasMore);
          const nextPosition: SubagentPosition = {
            run: detail.id,
            cursor: page.nextCursor ?? page.tailCursor,
            revision: pageRevision,
            finished: page.nextCursor ? undefined : pageRevision ?? settled,
          };
          position.current = nextPosition;
          putCachedSubagentEntry(cacheScope, accountGeneration, target, {
            run: detail,
            entries: nextEntries,
            hasMore: nextHasMore,
            position: nextPosition,
          });
        } else if (page.supported === false) {
          position.current = null;
          setEntries([]);
          setHasMore(false);
          putCachedSubagentEntry(cacheScope, accountGeneration, target, {
            run: detail,
            entries: [],
            hasMore: false,
            position: null,
          });
        }
      } catch (cause) {
        if (isCurrent() && readEpoch.current === epoch) {
          if (cause instanceof Error && /cursor/i.test(cause.message)) {
            position.current = null;
          }
          setLoadError(isRemoteSubagentControlUpdateRequired(cause) ? 'upgrade' : 'failed');
        }
      } finally {
        if (isCurrent()) setLoading(false);
      }
    })();
    inFlightRead.current = { generation, promise };
    void promise.finally(() => {
      if (inFlightRead.current?.promise === promise) inFlightRead.current = null;
    });
    return promise;
  }, [accountGeneration, invoke, target]);

  useLayoutEffect(() => {
    const children = run?.children;
    if (busy || run?.provider !== 'pi' || !children?.some(child => child.identityAliases?.length)) return;
    setDrafts(previous => {
      let next = previous;
      for (const child of children) {
        if (child.id === 'all' || Object.hasOwn(previous, child.id)) continue;
        const matches = child.identityAliases?.filter(id => id !== 'all' && Object.hasOwn(previous, id));
        if (matches?.length !== 1) continue;
        const source = matches[0]!;
        const draft = previous[source];
        if (!draft || children.some(other => other !== child && (other.id === source || other.identityAliases?.includes(source)))) continue;
        if (next === previous) next = { ...previous };
        next[child.id] = draft;
        delete next[source];
      }
      return next;
    });
  }, [busy, run]);

  useEffect(() => {
    const cached = getCachedSubagentEntry(accountGeneration, target);
    if (cached) {
      position.current = cached.position ? { ...cached.position } : null;
      setEntries(cached.entries);
      setHasMore(cached.hasMore);
      setRun(cached.run);
      setLoading(false);
    } else {
      position.current = null;
      setEntries([]);
      setHasMore(false);
      setRun(null);
      setLoading(true);
    }
    setLoadError(null);
    setError(null);
    setSelectedChildId(null);
  }, [target.provider, target.deviceId, target.sessionId, target.runIdOrAlias, accountGeneration]);

  useEffect(() => {
    scope.current++;
    alive.current = visible && foreground;
    if (!visible || !foreground) return () => { alive.current = false; scope.current++; };
    if (!getCachedSubagentEntry(accountGeneration, target)) {
      setLoading(true);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    const poll = async () => {
      if (cancelled) return;
      await read();
      if (!cancelled) timer = setTimeout(() => void poll(), target.provider === 'pi' ? POLL_MS : 5_000);
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      alive.current = false;
      scope.current++;
    };
  }, [visible, foreground, target.provider, target.deviceId, target.sessionId, target.runIdOrAlias, accountGeneration, read]);

  const child = run ? currentChild(run, selectedChildId) : undefined;
  const recordedModel = run?.provider === 'pi' ? child?.model : undefined;
  const childModel = typeof recordedModel === 'string' ? recordedModel.trim() : '';
  const actions = run?.provider === 'pi' ? piSubagentAvailableActions(run, child, parentIsPi) : null;
  const draftKey = child?.id ?? 'all';
  const draft = drafts[draftKey] ?? '';
  const send = async (action: PiSubagentControlAction) => {
    if (!run || !foreground || AppState.currentState !== 'active' || busyRef.current || !actions) return;
    if ((action === 'steer' && !actions.steer)
      || (action === 'follow_up' && !actions.followUp)
      || (action === 'resume' && !actions.resume)
      || (action === 'stop' && !actions.stop)) return;
    const message = action === 'stop' ? undefined : draft.trim();
    if (action !== 'stop' && !message) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const generation = scope.current;
    const isCurrent = () => alive.current && scope.current === generation && AppState.currentState === 'active';
    try {
      const ok = await controlPiSubagent(invoke, target, run, action, message, child?.id, () => {
        if (!isCurrent()) throw new Error('Subagent view changed');
      });
      if (!isCurrent()) return;
      if (!ok) {
        setError('failed');
        return;
      }
      readEpoch.current++;
      if (action !== 'stop') setDrafts(current => ({ ...current, [draftKey]: '' }));
      const refreshed = read(true);
      const changesRunStatus = action === 'stop' || action === 'resume';
      if (changesRunStatus) await refreshed;
    } catch (cause) {
      if (isCurrent()) {
        const stopFailure = action === 'stop' ? remoteSubagentStopFailureKind(cause) : null;
        setError(stopFailure === 'unsupported' ? 'stopUnsupported'
          : stopFailure === 'unreachable' ? 'stopUnreachable'
            : isRemoteSubagentControlUpdateRequired(cause) ? 'upgrade' : 'failed');
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const childOptions = run?.children ?? [];
  const visibleEntries = child
    ? entries.filter(entry => !entry.childId || entry.childId === child.id || child.identityAliases?.includes(entry.childId))
    : childOptions.length > 1 ? [] : entries;
  const result = child ? child.output : run?.returnedResult;
  return <CompanionSheet visible={visible} onClose={onClose} onClosed={onClosed}
    initialSnap="full" title={run?.title?.trim() || t('message.piSubagentControl.title')}
    testID="piSubagent.sheet">
    <View style={styles.body}>
      {loading && !run ? <Text style={styles.note}>{t('message.piSubagentControl.loading')}</Text> : null}
      {!loading && !run && !loadError ? <Text style={styles.note}>{t('message.piSubagentControl.unavailable')}</Text> : null}
      {loadError ? <ErrorNotice message={t(loadError === 'upgrade'
        ? 'message.piSubagentControl.upgrade' : 'message.piSubagentControl.loadFailed')}
        actions={<MainWindowActionButton action={{ label: t('chat.retry'), onPress: () => void read(true) }} />} /> : null}
      {run ? <>
        <Text style={styles.note}>{t(subagentActivityLabelKey(run.capabilities.reportedActivity) ?? `message.renderer.status${run.status[0].toUpperCase()}${run.status.slice(1)}`)}</Text>
        {run.provider !== 'pi' && !visibleEntries.length ? <>
          {(run.activity ?? []).map(entry => (
            <Text key={entry.sequence} selectable style={styles.note}>
              {[entry.lastToolName, entry.summary].filter(Boolean).join(' · ') || t(`message.piSubagentControl.status.${entry.status}`)}
            </Text>
          ))}
        </> : null}
        {childOptions.length > 1 ? <View style={styles.children}>
          <MainWindowOptionButton label={t('message.piSubagentControl.overview')} selected={!child} onPress={() => setSelectedChildId(null)} testID="piSubagent.child" />
          {childOptions.map((option, index) => <MainWindowOptionButton key={option.id}
            label={option.title || option.role || `${index + 1}`}
            selected={child?.id === option.id}
            onPress={() => setSelectedChildId(option.id)} testID="piSubagent.child" />)}
        </View> : null}
        {child ? <Text style={styles.note}>{t(child.status === 'unknown' ? 'settings.updateInfo.unknown' : `message.piSubagentControl.status.${child.status}`)}</Text> : null}
        <Text selectable style={styles.note} testID="piSubagent.model">
          {`${t('message.systemCard.modelLabel')}: ${childModel || t('message.usageCost.unknownModel')}`}
        </Text>
        <SubagentConversation entries={visibleEntries} assignment={child?.task || run.description} result={result ?? undefined} renderMessage={renderMessage} />
        {hasMore ? <MainWindowActionButton action={{ label: t('devices.glance.showMore'), onPress: () => void read(true) }} /> : null}
        {actions?.followUp || actions?.resume ? <>
          <TextInput accessibilityLabel={t('message.piSubagentControl.message')}
            multiline maxLength={32_000} value={draft}
            onChangeText={value => setDrafts(current => ({ ...current, [draftKey]: value }))}
            placeholder={t(actions.resume ? 'message.piSubagentControl.resumeHint' : 'message.piSubagentControl.followUpHint')}
            style={styles.input} testID="piSubagent.draft" />
          <View style={styles.buttons}>
            {actions.resume ? <MainWindowActionButton action={{ label: t('message.piSubagentControl.resume'), disabled: !draft.trim() || busy,
              busy, onPress: () => void send('resume'), testID: 'piSubagent.resume' }} /> : <>
              <MainWindowActionButton action={{ label: t('message.piSubagentControl.followUp'), disabled: !draft.trim() || busy,
                busy, onPress: () => void send('follow_up'), testID: 'piSubagent.followUp' }} />
              {actions.steer ? <MainWindowActionButton action={{ label: t('message.piSubagentControl.steer'), disabled: !draft.trim() || busy,
                busy, onPress: () => void send('steer'), testID: 'piSubagent.steer' }} /> : null}
            </>}
          </View>
        </> : null}
        {actions?.stop ? <MainWindowActionButton action={{ label: t('message.piSubagentControl.stop'), tone: 'danger', disabled: busy,
          busy, onPress: () => void send('stop'), testID: 'piSubagent.stop' }} /> : null}
        {run.provider === 'pi' && run.status === 'running' && child && child.status !== 'running' && child.status !== 'queued'
          ? <Text style={styles.note}>{t('message.piSubagentControl.childEndedControlHint')}</Text> : null}
        {error ? <ErrorNotice message={t(error === 'upgrade' ? 'message.piSubagentControl.upgrade'
          : error === 'stopUnsupported' ? 'message.piSubagentControl.remoteStopUnsupported'
            : error === 'stopUnreachable' ? 'message.piSubagentControl.remoteStopUnreachable'
              : 'message.piSubagentControl.controlFailed')} /> : null}
        {loadError ? <Text style={styles.note}>{t('message.piSubagentControl.refreshFailed')}</Text> : null}
      </> : null}
    </View>
  </CompanionSheet>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  body: { gap: spacing.md, paddingVertical: spacing.md },
  note: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, color: colors.textSecondary },
  result: { fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.regular, color: colors.textPrimary },
  children: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  input: { minHeight: 88, maxHeight: 180, padding: spacing.md, textAlignVertical: 'top',
    borderRadius: radius.container, borderWidth: 1, borderColor: colors.border,
    backgroundColor: colors.surfaceElevated, color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
});
