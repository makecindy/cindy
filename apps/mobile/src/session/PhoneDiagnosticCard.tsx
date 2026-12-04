import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState, StyleSheet, View } from 'react-native';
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
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { NativeSwitch } from '@/platform/chrome';
import { useTheme, useThemedStyles, fontWeight, lineHeight, type ThemeColors } from '@/theme';
import { spacing, typeScale } from '@/theme/tokens';
import { DEBUG_FILE_BYTES, DEBUG_FILE_COUNT, DEBUG_RETENTION_MS, createDiagnosticUploadFile, compressMobileDebugRange } from '@/debug/mobileDebugFiles';
import {
  diagnosticCardOpenedAt, diagnosticsEnabled, flushDiagnostics, hydrateDiagnostics,
  setDiagnosticsEnabled, subscribeDiagnosticsRecording,
} from '@/debug/localDiagnostics';

const MAX_BYTES = DEBUG_FILE_BYTES * DEBUG_FILE_COUNT;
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
  const range = openedAt !== undefined ? t('interaction.phoneDiagnostics.sinceEnabled')
    : t(all ? 'interaction.phoneDiagnostics.all' : 'interaction.phoneDiagnostics.recent', { days: DEBUG_RETENTION_MS / 86400_000 });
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
    if (!requestId || !ready || busyRef.current || (action === 'upload' && !sent && estimatedKb === null)) return;
    busyRef.current = true;
    estimateAbort.current?.abort();
    setBusy(true);
    setFailedAction(null);
    setPhase('working');
    const controller = new AbortController();
    abort.current = controller;
    const owner = getMobileAuthOwner();
    const assertCurrent = () => {
      if (controller.signal.aborted || !owner.accountKey || !isMobileAuthOwnerCurrent(owner)) throw new Error('Diagnostic request cancelled');
    };
    let file: File | undefined;
    try {
      assertCurrent();
      if (action === 'enable') {
        if (!diagnosticsEnabled()) await setDiagnosticsEnabled(true, { autoClose, requestId });
        return;
      }
      if (action === 'upload' && !sent) {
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
        const attachment = await uploadMobileAttachmentFromFile(
          { name: file.name, size: bytes, mimeType: 'application/gzip' }, file.uri,
          { token, deviceId, signal: controller.signal },
        );
        assertCurrent();
        const queued = buildQueuedTextMessage(session, t('interaction.phoneDiagnostics.message'), new Date(),
          `phone-diagnostics:${requestId}`, { attachments: [attachment] });
        // Wait for the same durable queue receipt as ordinary mobile delivery;
        // retrying this card keeps the request-scoped clientId.
        queued.durableDelivery = true;
        setPhase('sending');
        const projection = await maker.input.enqueue(sessionId, queued, { sendAtMs: Date.now() });
        assertCurrent();
        remoteSessionStore.setInputProjection(sessionId, projection);
        setSent(true);
      }
      assertCurrent();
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
    <MainWindowActionButton grow numberOfLines={0} action={{
      label: title, tone: primary ? 'primary' : 'secondary',
      disabled: busy || !ready || (action === 'upload' && !sent && estimatedKb === null), onPress: () => void run(action),
    }} />
  );
  if (!requestId || !purpose || !computer) return null;
  return <View style={styles.root}>
    <Text style={styles.purpose}>{purpose}</Text>
    {!ready ? <ActivityIndicator color={colors.textSecondary} /> : !enabled && !sent ? <>
      <Text style={styles.description}>{t('interaction.phoneDiagnostics.recordingInfo', { mb: MAX_BYTES / (1024 * 1024), days: DEBUG_RETENTION_MS / 86400_000 })}</Text>
      <View style={styles.option}>
        <Text style={styles.optionLabel}>{t('interaction.phoneDiagnostics.autoClose')}</Text>
        <NativeSwitch disabled={busy} value={autoClose} onValueChange={setAutoClose}
          seedColor={colors.inputCaret} accessibilityLabel={t('interaction.phoneDiagnostics.autoClose')} />
      </View>
    </> : <>
      {openedAt !== undefined && <Text style={styles.description}>{t('interaction.phoneDiagnostics.reproduce')}</Text>}
      <Text style={styles.description}>{t('interaction.phoneDiagnostics.uploadInfo', { range, computer, size: estimatedKb ?? '…' })}</Text>
      {openedAt === undefined && !sent && <View style={styles.option}>
        <Text style={styles.optionLabel}>{t('interaction.phoneDiagnostics.all', { days: DEBUG_RETENTION_MS / 86400_000 })}</Text>
        <NativeSwitch disabled={busy} value={all} onValueChange={setAll}
          seedColor={colors.inputCaret} accessibilityLabel={t('interaction.phoneDiagnostics.all', { days: DEBUG_RETENTION_MS / 86400_000 })} />
      </View>}
    </>}
    {busy && <View style={styles.progress}>
      <ActivityIndicator color={colors.textSecondary} /><Text style={styles.description}>{t('interaction.phoneDiagnostics.' + phase)}</Text>
    </View>}
    {(failedAction || estimateFailed) && <Text style={styles.description}>{t('interaction.phoneDiagnostics.failed')}</Text>}
    <View style={styles.actions}>
      {!sent && button(t(failedAction === 'declined' ? 'interaction.phoneDiagnostics.retry' : enabled ? 'interaction.phoneDiagnostics.noUpload' : 'interaction.phoneDiagnostics.noThanks'), 'declined')}
      {enabled && !sent && estimateFailed
        ? <MainWindowActionButton grow action={{
            label: t('interaction.phoneDiagnostics.retry'), tone: 'primary', disabled: busy,
            onPress: () => { setEstimate(null); retryEstimate(value => value + 1); },
          }} />
        : button(t(failedAction && failedAction !== 'declined' ? 'interaction.phoneDiagnostics.retry' : enabled || sent ? 'interaction.phoneDiagnostics.upload' : 'interaction.phoneDiagnostics.enable'),
          enabled || sent ? 'upload' : 'enable', true)}
    </View>
  </View>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  root: { gap: spacing.sm, padding: spacing.md },
  purpose: {
    fontSize: typeScale.subtitle, lineHeight: lineHeight.subtitle, fontWeight: fontWeight.medium,
    color: colors.textPrimary,
  },
  description: {
    fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular,
    color: colors.textSecondary,
  },
  option: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
  optionLabel: {
    flex: 1, fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.medium,
    color: colors.textPrimary,
  },
  progress: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  actions: { flexDirection: 'row', gap: spacing.sm },
});
