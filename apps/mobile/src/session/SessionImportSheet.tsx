import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import Svg, { G, Path } from 'react-native-svg';
import { useTranslation } from 'react-i18next';
import { Check, CircleCheck, CircleX, Clock, TriangleAlert } from 'lucide-react-native';
import { REMOTE_RESOURCE_GET_CHANNEL, REMOTE_RESOURCE_PROTOCOL_VERSION } from '@cindy/device-link';
import { FALLBACK_IMPORT_SOURCE_MARK, IMPORT_SOURCE_MARKS, IMPORT_SOURCE_NAMES, type ImportSourceKey } from '@cindy/maker-shared/import-source-marks';
import { PROVIDER_LOGO_PATHS } from '@cindy/model-providers/branding';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import { Text, TextInput } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { MobileAgentMark } from '@/components/MobileAgentMark';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { invokeRemoteResourceAction, SESSION_IMPORT_REMOTE_COLLECTION, SESSION_IMPORT_REMOTE_PRIMITIVES } from '@/device-link/remoteResources';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { TerminalRelay } from './TerminalRelay';
import { CompanionSheet } from './CompanionSheet';
import { coldStartRelayKey } from './mobileColdStartCache';

const COLLECTION = SESSION_IMPORT_REMOTE_COLLECTION;
const [PRIMITIVE] = SESSION_IMPORT_REMOTE_PRIMITIVES;
const CONFIRM_COUNT = 50;
const CONFIRM_BYTES = 1024 * 1024 * 1024;
const MAX_KEYS = 400;
const HARNESS: Record<string, string> = { cc: 'Claude Code', codex: 'Codex', pi: 'Pi' };
const MAX_SESSION_IMPORT_CACHE = 16;
const SESSION_IMPORT_CACHE_TTL_MS = 5 * 60 * 1000;

interface SessionImportCacheScope {
  owner: MobileAuthOwnerGeneration;
  relayKey: string;
  relayGeneration: number;
}

interface SessionImportCacheEntry {
  deviceId: string;
  scan: ScanData;
  updatedAt: number;
}

const sessionImportScanCache = new Map<string, SessionImportCacheEntry>();

export function clearSessionImportCache(): void {
  sessionImportScanCache.clear();
}

function captureSessionImportScope(): SessionImportCacheScope | null {
  const owner = getMobileAuthOwner();
  if (owner.switching || !owner.accountKey.trim()) return null;
  return {
    owner,
    relayKey: coldStartRelayKey(getActiveSelfHostedRelay()),
    relayGeneration: getSelfHostedRelayRouteGeneration(),
  };
}

function isSessionImportScopeCurrent(scope: SessionImportCacheScope | null): scope is SessionImportCacheScope {
  if (!scope) return false;
  return (
    isMobileAuthOwnerCurrent(scope.owner)
    && coldStartRelayKey(getActiveSelfHostedRelay()) === scope.relayKey
    && getSelfHostedRelayRouteGeneration() === scope.relayGeneration
  );
}

function sessionImportCacheKey(scope: SessionImportCacheScope, deviceId: string, locale: string): string {
  return JSON.stringify([
    scope.owner.accountKey,
    scope.owner.generation,
    scope.relayKey,
    scope.relayGeneration,
    deviceId,
    locale,
  ]);
}

function getCachedSessionImportScan(deviceId: string, locale: string): ScanData | undefined {
  const scope = captureSessionImportScope();
  if (!scope || !deviceId) return undefined;
  const key = sessionImportCacheKey(scope, deviceId, locale);
  const entry = sessionImportScanCache.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.updatedAt > SESSION_IMPORT_CACHE_TTL_MS) {
    sessionImportScanCache.delete(key);
    return undefined;
  }
  sessionImportScanCache.delete(key);
  sessionImportScanCache.set(key, entry);
  return entry.scan;
}

function putCachedSessionImportScan(
  scope: SessionImportCacheScope | null,
  deviceId: string,
  locale: string,
  scan: ScanData,
): void {
  if (!isSessionImportScopeCurrent(scope) || !deviceId) return;
  const key = sessionImportCacheKey(scope, deviceId, locale);
  sessionImportScanCache.delete(key);
  sessionImportScanCache.set(key, { deviceId, scan, updatedAt: Date.now() });
  while (sessionImportScanCache.size > MAX_SESSION_IMPORT_CACHE) {
    const oldest = sessionImportScanCache.keys().next().value;
    if (oldest === undefined) return;
    sessionImportScanCache.delete(oldest);
  }
}

function invalidateSessionImportDevice(deviceId: string): void {
  for (const [key, entry] of sessionImportScanCache.entries()) {
    if (entry.deviceId === deviceId) sessionImportScanCache.delete(key);
  }
}

subscribeMobileAuthOwner(() => {
  clearSessionImportCache();
});

subscribeSelfHostedRelayRoute(() => {
  clearSessionImportCache();
});

interface Candidate {
  key: string; source: ImportSourceKey; title: string; group: string; groupName: string; dialogue: boolean;
  updatedAt: number; archived: boolean; sizeBytes: number; missingDir: boolean; unsupported: boolean;
}
interface ScanData { kind: 'scan'; terminalRelay?: true; total: number; candidates: Candidate[]; hiddenTotal: number }
interface JobItem { key: string; source: ImportSourceKey; title: string; status: string; step: string | null; messagesWritten: number; mode: string | null; harness: string | null; harnessLabel?: string | null; issue: string | null; sessionId: string | null }
interface JobData { kind: 'job'; requestId: string; status: string; items: JobItem[] }

function blockData(raw: unknown): unknown {
  const blocks = (raw as { blocks?: Array<{ primitive?: string; data?: unknown }> } | null)?.blocks;
  return blocks?.find(b => b.primitive === PRIMITIVE)?.data;
}

export function ImportSourceMarkNative({ source, color, size = iconSize.md }: { source: ImportSourceKey; color: string; size?: number }) {
  if (source === 'claude') return <MobileAgentMark agentKind="claude-code" color={color} size={size} />;
  if (source === 'codex' || source === 'pi') return <MobileAgentMark agentKind={source} color={color} size={size} />;
  const mark = source === 'opencode' || source === 'deepseek'
    ? { viewBox: '0 0 24 24', paths: [PROVIDER_LOGO_PATHS[source]] }
    : (IMPORT_SOURCE_MARKS[source] ?? FALLBACK_IMPORT_SOURCE_MARK);
  return <Svg accessible={false} width={size} height={size} viewBox={mark.viewBox}>
    <G fill={color} fillRule="evenodd" clipRule="evenodd">{mark.paths.map((d, i) => <Path key={i} d={d} />)}</G>
  </Svg>;
}

const ImportCandidateRow = memo(function ImportCandidateRow({ candidate, selected, disabled, separated, sameTitle, onToggle }: {
  candidate: Candidate; selected: boolean; disabled: boolean; separated: boolean; sameTitle: boolean; onToggle(key: string): void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const source = sameTitle ? IMPORT_SOURCE_NAMES[candidate.source] : undefined;
  const meta = [
    source === candidate.title ? undefined : source,
    candidate.unsupported ? t('devices.sessionImport.unsupported') : candidate.archived ? t('devices.sessionImport.archived') : undefined,
  ].filter(Boolean);
  return <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: selected, disabled: candidate.unsupported }} accessibilityLabel={candidate.title} accessibilityValue={sameTitle && meta.length ? { text: meta.join(', ') } : undefined}
    disabled={disabled} onPress={() => onToggle(candidate.key)} style={[styles.row, separated && styles.separator]} testID={`sessionImport.row.${candidate.key}`}>
    <View style={[styles.check, selected && styles.checkOn, candidate.unsupported && styles.dim]}>{selected ? <Check size={iconSize.sm} strokeWidth={iconStroke.bold} color={colors.ctaText} /> : null}</View>
    <View style={[styles.markSlot, candidate.unsupported && styles.dim]}><ImportSourceMarkNative source={candidate.source} color={colors.textPrimary} /></View>
    <View style={styles.flex}>
      <Text numberOfLines={1} style={[styles.title, candidate.unsupported && styles.dimText]}>{candidate.title}</Text>
      {meta.length ? <Text style={styles.count}>{meta.join(' · ')}</Text> : null}
    </View>
  </Pressable>;
});

export function SessionImportSheet({ visible, onClose, onClosed, deviceId, deviceName, online, onOpenSession }: {
  visible: boolean; onClose(): void; onClosed?(): void; deviceId: string; deviceName: string; online: boolean; onOpenSession(sessionId: string): void;
}) {
  const { t, i18n } = useTranslation();
  const tr = (key: string, vars?: Record<string, unknown>) => t(`devices.sessionImport.${key}`, vars);
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { invoke, openLink } = useDeviceLinkActions();
  const [scan, setScan] = useState<ScanData | undefined>(() =>
    getCachedSessionImportScan(deviceId, i18n.language),
  );
  const [job, setJob] = useState<JobData>();
  const [error, setError] = useState(false);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const [relay, setRelay] = useState<SessionImportCacheScope | null>(null);
  useEffect(() => {
    const reset = () => setRelay(null);
    reset();
    const offOwner = subscribeMobileAuthOwner(reset);
    const offRelay = subscribeSelfHostedRelayRoute(reset);
    return () => { offOwner(); offRelay(); };
  }, [deviceId, visible, online]);

  useEffect(() => {
    setScan(getCachedSessionImportScan(deviceId, i18n.language));
  }, [deviceId, i18n.language]);

  const get = useCallback(async (id: string) => {
    await openLink(deviceId);
    const raw = await invoke(deviceId, REMOTE_RESOURCE_GET_CHANNEL, [{
      ref: { collectionId: COLLECTION, kind: 'import', id },
      client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: SESSION_IMPORT_REMOTE_PRIMITIVES, locale: i18n.language },
    }]);
    return blockData(raw);
  }, [deviceId, invoke, openLink, i18n.language]);

  const load = useCallback(async (force: boolean) => {
    setError(false);
    const cacheScope = captureSessionImportScope();
    try {
      const latest = await get('job:latest') as JobData | undefined;
      if (alive.current && latest?.status === 'running') setJob(latest);
      const data = await get(force ? 'scan:force' : 'scan') as ScanData | undefined;
      if (data?.kind === 'scan') {
        putCachedSessionImportScan(cacheScope, deviceId, i18n.language, data);
        if (alive.current) setScan(data);
      }
    } catch {
      if (alive.current) setError(true);
    }
  }, [deviceId, get, i18n.language]);

  useEffect(() => {
    alive.current = true;
    if (visible) void load(false);
    return () => { alive.current = false; };
  }, [visible, load]);

  const [pollTick, setPollTick] = useState(0);
  useEffect(() => {
    if (!job || job.status !== 'running') return;
    const timer = setTimeout(() => {
      void get(`job:${job.requestId}`).then(data => {
        if (!alive.current) return;
        if ((data as JobData | undefined)?.kind === 'job') setJob(data as JobData);
        else setPollTick(n => n + 1);
      }).catch(() => {
        if (alive.current) setPollTick(n => n + 1);
      });
    }, 1000);
    return () => clearTimeout(timer);
  }, [job, get, pollTick]);

  const visibleItems = useMemo(() => {
    const kw = query.trim().toLocaleLowerCase();
    return (scan?.candidates ?? []).filter(c => !kw || c.title.toLocaleLowerCase().includes(kw) || c.groupName.toLocaleLowerCase().includes(kw));
  }, [scan, query]);
  const groups = useMemo(() => {
    const map = new Map<string, Candidate[]>();
    for (const c of visibleItems) map.set(c.group, [...(map.get(c.group) ?? []), c]);
    return [...map.entries()].sort(([a], [b]) => Number(a === 'dialogue') - Number(b === 'dialogue'));
  }, [visibleItems]);
  const byKey = useMemo(() => new Map((scan?.candidates ?? []).map(c => [c.key, c])), [scan]);
  const sameTitles = useMemo(() => {
    const seen = new Set<string>();
    const repeated = new Set<string>();
    for (const c of scan?.candidates ?? []) (seen.has(c.title) ? repeated : seen).add(c.title);
    return repeated;
  }, [scan]);
  const picked = [...selected].map(k => byKey.get(k)).filter((c): c is Candidate => !!c);
  const pickedBytes = picked.reduce((acc, c) => acc + c.sizeBytes, 0);
  const formatSize = (bytes: number) => {
    const gb = bytes >= CONFIRM_BYTES;
    const nf = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: gb ? 1 : 0 });
    return gb ? `${nf.format(bytes / CONFIRM_BYTES)} GB` : `${nf.format(Math.max(1, bytes / 1048576))} MB`;
  };

  const toggle = useCallback((key: string) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
    setConfirming(false);
  }, []);

  const start = async () => {
    if (busy || !online || picked.length === 0) return;
    if (!confirming && (picked.length > CONFIRM_COUNT || pickedBytes > CONFIRM_BYTES)) { setConfirming(true); return; }
    setBusy(true); setError(false);
    try {
      const keys = picked.map(c => c.key).slice(0, MAX_KEYS);
      const response = await invokeRemoteResourceAction(invoke, { deviceId, deviceName }, { collectionId: COLLECTION, actionId: 'import', input: { keys } }, i18n.language);
      const data = response.result as JobData | undefined;
      if (alive.current && data?.kind === 'job') { setJob(data); setSelected(new Set()); setConfirming(false); }
    } catch {
      if (alive.current) setError(true);
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const stop = () => { if (job) void invokeRemoteResourceAction(invoke, { deviceId, deviceName }, { collectionId: COLLECTION, actionId: 'cancel', input: { requestId: job.requestId } }, i18n.language).catch(() => undefined); };
  const done = () => {
    invalidateSessionImportDevice(deviceId);
    setJob(undefined);
    void load(true);
  };

  const resultLine = (it: JobItem): { icon: React.ReactNode; text: string } => {
    const size = iconSize.sm;
    if (it.status === 'queued') return { icon: <Clock size={size} strokeWidth={iconStroke.regular} color={colors.textTertiary} />, text: tr('queued') };
    if (it.status === 'running') return { icon: <Clock size={size} strokeWidth={iconStroke.regular} color={colors.textTertiary} />, text: it.step === 'copy' ? tr('copy') : it.step === 'verify' ? tr('verify') : tr('messages', { count: it.messagesWritten }) };
    if (it.status === 'action') return { icon: <TriangleAlert size={size} strokeWidth={iconStroke.regular} color={colors.warningFg} />, text: it.issue === 'directory-unconfirmed' ? tr('folderUnconfirmed') : tr('missingDir') };
    if (it.status === 'failed') return { icon: <CircleX size={size} strokeWidth={iconStroke.regular} color={colors.statusError} />, text: tr(`failure.${it.issue ?? 'read-failed'}`) };
    if (it.status === 'cancelled') return { icon: <Clock size={size} strokeWidth={iconStroke.regular} color={colors.textTertiary} />, text: tr('cancelled') };
    const harness = it.harnessLabel || HARNESS[it.harness ?? 'cc'] || 'Claude Code';
    return { icon: <CircleCheck size={size} strokeWidth={iconStroke.regular} color={colors.statusDone} />, text: it.mode === 'native' ? tr('readyNative', { harness }) : tr('readyHandoff', { harness }) };
  };

  const showingRelay = visible && online && scan?.terminalRelay && isSessionImportScopeCurrent(relay);
  const continueTerminal = async (id: string, revision: string) => {
    if (!isSessionImportScopeCurrent(relay)) return;
    const response = await invokeRemoteResourceAction(invoke, { deviceId, deviceName }, {
      collectionId: COLLECTION, actionId: 'continue-terminal', input: { id, revision, confirmed: true },
    }, i18n.language);
    if (!alive.current || !isSessionImportScopeCurrent(relay)) return;
    const data = response.result as JobData | undefined;
    if (data?.kind !== 'job') throw Error('Missing terminal import job');
    setSelected(new Set());
    setConfirming(false);
    setJob(data);
  };
  const running = job?.status === 'running';
  const count = (s: string) => job?.items.filter(it => it.status === s).length ?? 0;
  const order: Record<string, number> = { action: 0, failed: 1, cancelled: 2, ready: 3 };
  const jobItems = job ? (running ? job.items : [...job.items].sort((a, b) => (order[a.status] ?? 4) - (order[b.status] ?? 4))) : [];

  const footer = job ? <View style={styles.footer}>
    {running ? <Text style={styles.note}>{tr('background')}</Text> : null}
    <MainWindowActionButton grow action={running ? { label: tr('stop'), onPress: stop, testID: 'sessionImport.stop' } : { label: tr('done'), tone: 'primary', onPress: done, testID: 'sessionImport.done' }} />
  </View> : !showingRelay && scan && scan.candidates.length > 0 ? <View style={styles.footer}>
    {confirming ? <Text style={styles.note}>{tr('confirmBody', { count: picked.length, size: formatSize(pickedBytes) })}</Text> : picked.length > 0 ? <Text style={styles.note}>{tr('selected', { count: picked.length, size: formatSize(pickedBytes) })}</Text> : null}
    <MainWindowActionButton grow action={{ label: picked.length ? tr('importCount', { count: picked.length }) : tr('import'), tone: 'primary', busy, disabled: !online || busy || picked.length === 0, onPress: () => void start(), testID: 'sessionImport.start' }} />
  </View> : undefined;

  return <CompanionSheet visible={visible} title={tr('title')} contentScrolls onClose={onClose} onClosed={onClosed} footer={footer} testID="sessionImport.sheet">
    <View style={styles.content}>
      {!online || error ? <Text accessibilityRole="alert" style={styles.note}>{!online ? t('devices.companionProfile.offline', { deviceName }) : tr('loadFailed')}</Text> : null}
      {error ? <MainWindowActionButton action={{ label: tr('retry'), disabled: !online, onPress: () => void load(true) }} /> : null}
      {!job && !showingRelay && scan?.terminalRelay && online && captureSessionImportScope() ? <MainWindowActionButton action={{
        label: tr('relayTitle'), disabled: busy, onPress: () => setRelay(captureSessionImportScope()), testID: 'sessionImport.relay',
      }} /> : null}
      {job ? <>
        <Text style={styles.heading}>{running ? tr('progressTitle', { count: job.items.length }) : tr('resultTitle', { count: count('ready') + count('action') })}</Text>
        {!running ? <View style={styles.summary}>
          {count('ready') ? <Text style={styles.note}>{tr('sumReady', { count: count('ready') })}</Text> : null}
          {count('action') ? <Text style={styles.note}>{tr('sumAction', { count: count('action') })}</Text> : null}
          {count('failed') ? <Text style={styles.note}>{tr('sumFailed', { count: count('failed') })}</Text> : null}
        </View> : <Text style={styles.count}>{job.items.length - count('queued') - count('running')} / {job.items.length}</Text>}
        <View style={styles.box}>
          {jobItems.map((it, i) => {
            const line = resultLine(it);
            const openable = !running && it.status === 'ready' && !!it.sessionId;
            return <Pressable key={it.key} accessibilityRole={openable ? 'button' : undefined} disabled={!openable} onPress={() => { if (it.sessionId) { onOpenSession(it.sessionId); onClose(); } }}
              style={[styles.resultRow, i > 0 && styles.separator]}>
              <View style={styles.markSlot}><ImportSourceMarkNative source={it.source} color={colors.textPrimary} /></View>
              <View style={styles.flex}>
                <Text numberOfLines={1} style={styles.title}>{it.title}</Text>
                <View style={styles.lineRow}>{line.icon}<Text style={[styles.note, styles.flex]}>{line.text}</Text></View>
              </View>
            </Pressable>;
          })}
        </View>
      </> : showingRelay && relay ? <TerminalRelay
        scope={JSON.stringify([relay.owner.accountKey, relay.relayKey, deviceId])}
        get={get} onBack={() => setRelay(null)} onContinue={continueTerminal}
        onOpen={id => { onOpenSession(id); onClose(); }}
      /> : !scan ? (!error ? <Text style={styles.note}>{tr('scanning')}</Text> : null) : scan.candidates.length === 0 ? <>
        <Text style={styles.heading}>{tr('emptyTitle')}</Text>
        <Text style={styles.note}>{tr('emptyDescription')}</Text>
        <View style={styles.supported}>{(Object.keys(IMPORT_SOURCE_NAMES) as ImportSourceKey[]).map(k => <View key={k} style={styles.supportedItem}>
          <ImportSourceMarkNative source={k} color={colors.textSecondary} /><Text style={styles.note}>{IMPORT_SOURCE_NAMES[k] ?? k}</Text></View>)}</View>
        <MainWindowActionButton action={{ label: tr('rescan'), disabled: !online, onPress: () => void load(true) }} />
      </> : <>
        <Text style={styles.sub}>{tr('found', { count: scan.total, device: deviceName })}</Text>
        <TextInput accessibilityLabel={tr('search')} placeholder={tr('search')} value={query} onChangeText={setQuery} style={styles.input} testID="sessionImport.search" />
        {groups.length === 0 ? <Text style={styles.note}>{tr('noMatch')}</Text> : null}
        {groups.map(([group, items]) => <View key={group} style={styles.group}>
          <View style={styles.groupHead}>
            <Text numberOfLines={1} style={[styles.groupName, styles.flex]}>{group === 'dialogue' ? tr('dialogue') : items[0]!.groupName}</Text>
            {items.some(c => c.missingDir) ? <Text style={styles.warn}>{tr('folderMissing')}</Text> : null}
            <Text style={styles.count}>{tr('groupTasks', { count: items.length })}</Text>
          </View>
          <View style={styles.box}>
            {items.map((c, i) => <ImportCandidateRow key={c.key} candidate={c} selected={selected.has(c.key)} disabled={c.unsupported || !!job} separated={i > 0} sameTitle={sameTitles.has(c.title)} onToggle={toggle} />)}
          </View>
        </View>)}
      </>}
    </View>
  </CompanionSheet>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  content: { gap: spacing.md },
  flex: { flex: 1, minWidth: 0 },
  heading: { fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.semibold, color: colors.textPrimary, textAlign: 'center' },
  sub: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, color: colors.textSecondary, textAlign: 'center' },
  summary: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', columnGap: spacing.md, rowGap: spacing.xs },
  note: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, color: colors.textSecondary },
  count: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, color: colors.textTertiary },
  warn: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, color: colors.warningFg },
  input: { minHeight: 44, borderRadius: radius.pill, paddingHorizontal: spacing.lg, fontSize: typeScale.bodySmall, color: colors.textPrimary, backgroundColor: colors.surfaceElevated, borderWidth: 1, borderColor: colors.border },
  group: { gap: spacing.xs },
  groupHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingHorizontal: spacing.xs },
  groupName: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium, color: colors.textSecondary },
  box: { backgroundColor: colors.surfaceElevated, borderWidth: 1, borderColor: colors.border, borderRadius: radius.container, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, minHeight: 48, paddingHorizontal: spacing.md + 2, paddingVertical: spacing.sm },
  resultRow: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.md, paddingHorizontal: spacing.md + 2, paddingVertical: spacing.md },
  separator: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  check: { width: 22, height: 22, borderRadius: radius.pill, borderWidth: 1.5, borderColor: colors.borderStrong, alignItems: 'center', justifyContent: 'center' },
  checkOn: { backgroundColor: colors.cta, borderColor: colors.cta },
  markSlot: { width: iconSize.md, alignItems: 'center', paddingTop: 2 },
  title: { fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, color: colors.textPrimary },
  dim: { opacity: 0.4 },
  dimText: { color: colors.textTertiary },
  lineRow: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.xs + 2, marginTop: 2 },
  supported: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.md, justifyContent: 'center' },
  supportedItem: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  footer: { gap: spacing.sm },
});
