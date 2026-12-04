import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Pressable, StyleSheet, View } from 'react-native';
import { ChevronDown } from 'lucide-react-native';
import type { File } from 'expo-file-system';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { useMobileMakerTransport } from '@/device-link/useMobileMakerTransport';
import { uploadMobileAttachmentFromFile } from '@/session/mobileAttachmentUpload';
import { buildQueuedTextMessage } from '@/session/inputProjection';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import type { PendingInteraction } from '@/session/types';
import { Text } from '@/components/AppText';
import { MainWindowActionButton, StatusDot } from '@/components/MobilePrimitives';
import { NativePullDownMenu, NativeSwitch, showActionMenu, usesNativePullDownMenu } from '@/platform/chrome';
import { useTheme, useThemedStyles, fontWeight, lineHeight, type ThemeColors } from '@/theme';
import { iconSize, iconStroke, radius, spacing, typeScale } from '@/theme/tokens';
import { DEBUG_FILE_BYTES, DEBUG_FILE_COUNT, DEBUG_RETENTION_MS, createDiagnosticUploadFile, compressMobileDebugRange } from '@/debug/mobileDebugFiles';
import {
  diagnosticCardOpenedAt, diagnosticsEnabled, flushDiagnostics, hydrateDiagnostics,
  setDiagnosticsEnabled, subscribeDiagnosticsRecording,
} from '@/debug/localDiagnostics';

const MAX_BYTES = DEBUG_FILE_BYTES * DEBUG_FILE_COUNT;
const RETENTION_DAYS = DEBUG_RETENTION_MS / 86400_000;
const THIRTY_MINUTES = 30 * 60_000;
const ESTIMATE_REFRESH_INTERVAL_MS = 30_000;

export function PhoneDiagnosticCard({ deviceId, sessionId, item }: {
  deviceId: string; sessionId: string; item: PendingInteraction;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const auth = useAuth();
  const maker = useMobileMakerTransport(deviceId);
  const requestId = typeof item.request.requestId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item.request.requestId) ? item.request.requestId : '';
  const purpose = typeof item.request.purpose === 'string' ? item.request.purpose.slice(0, 400) : '';
  const computer = typeof item.request.computerName === 'string' ? item.request.computerName.slice(0, 200) : '';
  const [ready, setReady] = useState(false);
  const [enabled, setEnabled] = useState(diagnosticsEnabled);
  const [openedAt, setOpenedAt] = useState(() => diagnosticCardOpenedAt(requestId));
  const [autoClose, setAutoClose] = useState(true);
  const [all, setAll] = useState(false);
  const [estimate, setEstimate] = useState<{ rangeKey: string; kb: number | null } | null>(null);
  const [estimateRetry, retryEstimate] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failedAction, setFailedAction] = useState<'enable' | 'upload' | 'declined' | null>(null);
  const [phase, setPhase] = useState<'working' | 'uploading' | 'sending'>('working');
  const [sent, setSent] = useState(false);
  const busyRef = useRef(false);
  const live = useRef(true);
  const abort = useRef<AbortController | null>(null);
  const estimateAbort = useRef<AbortController | null>(null);
  useEffect(() => {
    live.current = true;
    const sync = () => { setEnabled(diagnosticsEnabled()); setOpenedAt(diagnosticCardOpenedAt(requestId)); };
    const unsubscribe = subscribeDiagnosticsRecording(sync);
    void hydrateDiagnostics().then(() => { if (live.current) { sync(); setReady(true); } });
    return () => { live.current = false; unsubscribe(); abort.current?.abort(); };
  }, [requestId]);
  const rangeKey = openedAt === undefined ? (all ? 'all' : 'recent') : String(openedAt);
  const estimateForRange = estimate?.rangeKey === rangeKey ? estimate : null;
  const estimatedKb = estimateForRange?.kb ?? null;
  const estimateFailed = estimateForRange !== null && estimatedKb === null;
  const since = (now: number) => Math.max(now - DEBUG_RETENTION_MS, openedAt ?? now - (all ? DEBUG_RETENTION_MS : THIRTY_MINUTES));
  const canUpload = sent || openedAt !== undefined || estimatedKb !== null;
  useEffect(() => {
    if (!ready || !enabled || !requestId || sent) return;
    let current = true;
    let lastRefreshAt = -Infinity;
    const refresh = async () => {
      if (!current || busyRef.current || estimateAbort.current ||
          Date.now() - lastRefreshAt < ESTIMATE_REFRESH_INTERVAL_MS) return;
      lastRefreshAt = Date.now();
      const controller = new AbortController();
      estimateAbort.current = controller;
      try {
        await flushDiagnostics();
        const now = Date.now();
        const bytes = await compressMobileDebugRange(since(now), now, { signal: controller.signal });
        if (current && !controller.signal.aborted) setEstimate({ rangeKey, kb: Math.ceil(bytes / 1024) });
      } catch {
        if (current && !controller.signal.aborted) setEstimate({ rangeKey, kb: null });
      } finally {
        if (estimateAbort.current === controller) estimateAbort.current = null;
      }
    };
    setEstimate(null);
    void refresh();
    const listener = AppState.addEventListener('change', state => { if (state === 'active') void refresh(); });
    return () => {
      current = false;
      listener.remove();
      estimateAbort.current?.abort();
      estimateAbort.current = null;
    };
  }, [ready, enabled, requestId, all, openedAt, rangeKey, estimateRetry, sent]);

  const run = async (action: 'enable' | 'upload' | 'declined') => {
    if (!requestId || !ready || busyRef.current || (action === 'upload' && !canUpload)) return;
    busyRef.current = true;
    if (action === 'upload') estimateAbort.current?.abort();
    setBusy(true);
    setFailedAction(null);
    setPhase('working');
    const controller = new AbortController();
    abort.current = controller;
    const owner = getMobileAuthOwner();
    const assertCurrent = () => {
      if (controller.signal.aborted || !owner.accountKey || !isMobileAuthOwnerCurrent(owner)) throw new Error('Diagnostic request cancelled');
    };
    const clientId = `phone-diagnostics:${requestId}`;
    // This card never inserts an optimistic message. Only a host transcript
    // row proves acceptance; a transient pending queue item may still fail.
    const hasReceivedMessage = () =>
      remoteSessionStore.getSessions().some(s => s.id === sessionId && s.deviceLinkDeviceId === deviceId && s.status === 'active')
      && remoteSessionStore.getMessages(sessionId).some(message => message.role === 'user' && message.clientId === clientId);
    let file: File | undefined;
    try {
      assertCurrent();
      if (action === 'enable') {
        if (!diagnosticsEnabled()) await setDiagnosticsEnabled(true, { autoClose, requestId });
        return;
      }
      if (action === 'upload' && !sent && !hasReceivedMessage()) {
        await flushDiagnostics();
        assertCurrent();
        if (!diagnosticsEnabled()) throw new Error('Recording disabled');
        const now = Date.now();
        const actualOpenedAt = diagnosticCardOpenedAt(requestId);
        // A manual setting change invalidates this displayed range; ask again
        // rather than expanding the user's chosen range behind their back.
        if (actualOpenedAt !== openedAt) throw new Error('Recording range changed');
        const session = remoteSessionStore.getSessions().find(s => s.id === sessionId && s.deviceLinkDeviceId === deviceId && s.status === 'active');
        if (!session) throw new Error('Task no longer available');
        file = createDiagnosticUploadFile(requestId);
        const archive = file.open();
        let bytes: number;
        try {
          bytes = await compressMobileDebugRange(Math.max(now - DEBUG_RETENTION_MS,
            actualOpenedAt ?? now - (all ? DEBUG_RETENTION_MS : THIRTY_MINUTES)), now, {
            signal: controller.signal,
            onChunk: async chunk => { assertCurrent(); await archive.writeBytes(chunk); },
          });
        } finally {
          archive.close();
        }
        assertCurrent();
        const token = await auth.getAccessToken();
        assertCurrent();
        setPhase('uploading');
        const date = new Date(now);
        const pad = (n: number) => String(n).padStart(2, '0');
        const time = `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}.${pad(date.getMinutes())}`;
        const attachment = await uploadMobileAttachmentFromFile(
          { name: t('interaction.phoneDiagnostics.fileName', { time }), size: bytes, mimeType: 'application/gzip' }, file.uri,
          { token, deviceId, signal: controller.signal },
        );
        assertCurrent();
        const queued = buildQueuedTextMessage(session, t(actualOpenedAt !== undefined
          ? 'interaction.phoneDiagnostics.messageSinceEnabled'
          : all ? 'interaction.phoneDiagnostics.messageAll' : 'interaction.phoneDiagnostics.messageRecent'), new Date(),
          clientId, { attachments: [attachment] });
        // Wait for the same durable queue receipt as ordinary mobile delivery;
        // retrying this card keeps the request-scoped clientId.
        queued.durableDelivery = true;
        setPhase('sending');
        try {
          const projection = await maker.input.enqueue(sessionId, queued, { sendAtMs: Date.now() });
          assertCurrent();
          remoteSessionStore.setInputProjection(sessionId, projection);
        } catch (error) {
          assertCurrent();
          // The original durable receipt can be lost after the queue has
          // already dispatched the message. Use existing local host evidence.
          if (!hasReceivedMessage()) throw error;
        }
      }
      assertCurrent();
      if (action === 'upload') setSent(true);
      const result = await maker.resolveInteraction(requestId, { kind: 'phone_diagnostics', action: action === 'declined' ? 'declined' : 'uploaded' });
      assertCurrent();
      // A definitive negative receipt means the desktop forgot or replaced this
      // request. Close locally just like success; only ambiguous/network failures retry.
      if (typeof result?.accepted !== 'boolean') throw new Error('Diagnostic request receipt unavailable');
      remoteSessionStore.settleOptimisticInteractionDismiss(sessionId, requestId, { kind: 'confirmed' });
      remoteSessionStore.dismissInteraction(sessionId, requestId);
    } catch {
      if (live.current) setFailedAction(action);
    } finally {
      try { if (file?.exists) file.delete(); } catch { /* Cache file only. */ }
      busyRef.current = false;
      if (live.current) setBusy(false);
    }
  };
  const button = (title: string, action: 'enable' | 'upload' | 'declined', primary = false) => (
    <MainWindowActionButton density="compact" grow numberOfLines={0} action={{
      label: title, tone: primary ? 'primary' : 'secondary',
      disabled: busy || !ready || (action === 'upload' && !canUpload), onPress: () => void run(action),
    }} />
  );
  const primaryLabel = failedAction && failedAction !== 'declined' ? 'retry'
    : enabled || sent ? openedAt !== undefined && !sent ? 'reproducedUpload' : 'upload' : 'enable';
  const recentLabel = t('interaction.phoneDiagnostics.recent');
  const allLabel = t('interaction.phoneDiagnostics.all', { days: RETENTION_DAYS });
  const rangeLabel = all ? allLabel : recentLabel;
  const selectRange = (id: string) => {
    if (busyRef.current) return;
    if (id === 'recent' || id === 'all') setAll(id === 'all');
  };
  const status = busy ? t('interaction.phoneDiagnostics.' + phase)
    : failedAction || (estimateFailed && openedAt === undefined) ? t('interaction.phoneDiagnostics.failed') : null;
  const statusText = status ? <View style={styles.statusRow}>
    {busy && <ActivityIndicator size="small" color={colors.textSecondary} />}
    <Text numberOfLines={!enabled || openedAt !== undefined ? 2 : 1} style={[styles.description, styles.shrink]}>{status}</Text>
  </View> : null;
  const metaPrefix = t('interaction.phoneDiagnostics.metaPrefix');
  const metaSuffix = t('interaction.phoneDiagnostics.metaSuffix');
  const size = t('interaction.phoneDiagnostics.estimateSize', { size: estimatedKb ?? '…' });
  if (!requestId || !purpose || !computer) return null;
  return <View style={styles.root} testID="phoneDiagnostics.card">
    <Text numberOfLines={2} style={styles.purpose}>{purpose}</Text>
    <View accessible accessibilityLabel={metaPrefix + computer + metaSuffix} style={styles.meta}>
      <Text numberOfLines={1} style={styles.description}>{metaPrefix}</Text>
      <Text numberOfLines={1} ellipsizeMode="tail" style={[styles.description, styles.shrink]}>{computer}</Text>
      <Text numberOfLines={1} style={styles.description}>{metaSuffix}</Text>
    </View>
    {!ready ? <View style={styles.descriptionSlot}><ActivityIndicator color={colors.textSecondary} /></View> : !enabled && !sent ? <>
      <View style={styles.descriptionSlot}>
        {statusText ?? <Text numberOfLines={2} style={styles.description}>{t('interaction.phoneDiagnostics.recordingInfo', { mb: MAX_BYTES / (1024 * 1024), days: RETENTION_DAYS })}</Text>}
      </View>
      <View style={styles.option}>
        <Text style={[styles.optionLabel, styles.optionFlex]}>{t('interaction.phoneDiagnostics.autoClose')}</Text>
        <NativeSwitch disabled={busy} value={autoClose} onValueChange={setAutoClose}
          seedColor={colors.inputCaret} accessibilityLabel={t('interaction.phoneDiagnostics.autoClose')} />
      </View>
    </> : openedAt !== undefined ? <>
      <View style={styles.statusRow}>
        <StatusDot tone="ready" />
        <Text numberOfLines={1} style={styles.description}>{t('interaction.phoneDiagnostics.recordingStatus', { size })}</Text>
      </View>
      <View style={styles.descriptionSlot}>
        {statusText ?? <Text numberOfLines={2} style={styles.description}>{t('interaction.phoneDiagnostics.reproduceHint')}</Text>}
      </View>
    </> : <View style={styles.rangeRow}>
      {!sent && <NativePullDownMenu accessibilityLabel={rangeLabel}
        actions={[
          { id: 'recent', title: recentLabel, state: all ? 'off' : 'on' },
          { id: 'all', title: allLabel, state: all ? 'on' : 'off' },
        ]}
        disabled={busy} onAction={selectRange} style={styles.rangeMenu}>
        <Pressable accessibilityRole="button" accessibilityLabel={rangeLabel} disabled={busy}
          hitSlop={6} style={styles.rangeButton}
          onPress={usesNativePullDownMenu() ? undefined : () => {
            void showActionMenu({
              cancelLabel: t('session.common.cancel'),
              items: [{ key: 'recent', label: recentLabel }, { key: 'all', label: allLabel }],
            }).then(result => { if (result.kind === 'action') selectRange(result.key); });
          }}>
          <Text numberOfLines={1} style={[styles.optionLabel, styles.shrink]}>{rangeLabel}</Text>
          <ChevronDown size={iconSize.xs} strokeWidth={iconStroke.regular} color={colors.textSecondary} />
        </Pressable>
      </NativePullDownMenu>}
      {statusText ?? <Text numberOfLines={1} style={styles.size}>{size}</Text>}
    </View>}
    <View style={styles.actions}>
      {(!sent || busy) && button(t(enabled ? 'interaction.phoneDiagnostics.noUpload' : 'interaction.phoneDiagnostics.noThanks'), 'declined')}
      {enabled && !sent && openedAt === undefined && estimateFailed
        ? <MainWindowActionButton density="compact" grow action={{
            label: t('interaction.phoneDiagnostics.retry'), tone: 'primary', disabled: busy,
            onPress: () => { setEstimate(null); retryEstimate(value => value + 1); },
          }} />
        : button(t('interaction.phoneDiagnostics.' + primaryLabel),
          enabled || sent ? 'upload' : 'enable', true)}
    </View>
  </View>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  root: { gap: spacing.sm, paddingHorizontal: spacing.md },
  purpose: {
    fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.medium,
    color: colors.textPrimary,
  },
  description: {
    fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular,
    color: colors.textSecondary,
  },
  meta: { flexDirection: 'row', alignItems: 'center' },
  shrink: { flexShrink: 1, minWidth: 0 },
  descriptionSlot: { minHeight: 36, justifyContent: 'center' },
  option: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
  optionLabel: {
    fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium,
    color: colors.textPrimary,
  },
  rangeRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm, minHeight: 32 },
  rangeMenu: { flexShrink: 1, minWidth: 0 },
  rangeButton: {
    flexDirection: 'row', alignItems: 'center', gap: spacing.xs, height: 32,
    backgroundColor: colors.surfaceChip, borderRadius: radius.pill, paddingHorizontal: spacing.md,
  },
  optionFlex: { flex: 1 },
  size: { fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, color: colors.textTertiary },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flexShrink: 1 },
  actions: { flexDirection: 'row', gap: spacing.sm },
});
