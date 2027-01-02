import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AccessibilityInfo, Platform, StyleSheet, View } from 'react-native';
import Svg, { Circle } from 'react-native-svg';
import { Text } from '@/components/AppText';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronUp, Download, RotateCw, Share, Square } from 'lucide-react-native';
import { DELIVERY_VISIBLE_LIMIT, deliveryFileDetail } from '@cindy/maker-shared';
import { attachmentPreviewKind, hasVideoCover } from '@cindy/maker-shared/attachment-preview';
import type { PayloadToolFile } from '@cindy/maker-shared/payload-summary';
import { FileTypeIcon } from '@/components/FileTypeIcon';
import { getEffectiveAppState } from '@/platform/appForegroundState';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme } from '@/theme';
import {
  FILE_DOWNLOAD_CANCELLED, fileDownloadKey, fileDownloads, useFileDownloadState,
  type FileDownloadClaim, type FileDownloadState,
} from './fileDownloads';
import { MessageContentOpenButton } from './MessageContentOpenButton';
import { useMessageHistoryActive } from './messageHistoryActivity';
import { nativeFileShare } from './nativeFileShare';
import { nativeFileSave } from './nativeFileSave';

const THUMBNAIL_SIZE = 36;
const RING_SIZE = 28;
const RING_STROKE = 2.5;

const isImage = (file: PayloadToolFile) => attachmentPreviewKind(file.name || file.title) === 'image';
const nameOf = (file: PayloadToolFile) => file.name || file.title;
const isActive = (state: FileDownloadState | undefined) =>
  state?.phase === 'waiting' || state?.phase === 'downloading' || state?.phase === 'paused';
const percentOf = ({ loaded, total }: FileDownloadState) => total > 0 ? Math.floor(100 * loaded / total) : 0;

let sheetOpen = false;

function ProgressRing({ percent }: { percent: number }) {
  const { colors } = useTheme();
  const r = (RING_SIZE - RING_STROKE) / 2;
  const length = 2 * Math.PI * r;
  const circle = { cx: RING_SIZE / 2, cy: RING_SIZE / 2, r, strokeWidth: RING_STROKE, fill: 'none' };
  return <View style={styles.ring}>
    <Svg width={RING_SIZE} height={RING_SIZE} style={StyleSheet.absoluteFill}>
      <Circle {...circle} stroke={colors.border} />
      {percent > 0 && <Circle {...circle} stroke={colors.textPrimary} strokeLinecap="round"
        strokeDasharray={[length * percent / 100, length]} transform={`rotate(-90 ${RING_SIZE / 2} ${RING_SIZE / 2})`} />}
    </Svg>
    <Square size={iconSize.xxs} color={colors.textPrimary} fill={colors.textPrimary} />
  </View>;
}

function DeliveredFileRow({ file, first, deviceId, open, renderThumbnail, onShare, onSave, saving, saveDisabled }: {
  file: PayloadToolFile;
  first: boolean;
  deviceId?: string;
  open?: (file: PayloadToolFile) => void;
  renderThumbnail: (file: PayloadToolFile, size: number, fallback: ReactNode) => ReactNode;
  onShare: (file: PayloadToolFile) => void;
  onSave?: (file: PayloadToolFile) => void;
  saving?: boolean;
  saveDisabled?: boolean;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const focused = useMessageHistoryActive();
  const state = useFileDownloadState(deviceId, file.url);
  const name = nameOf(file);
  const failure = state?.phase === 'failed' ? t('files.browser.downloadFailed') : '';
  const announced = useRef(failure);
  useEffect(() => {
    if (announced.current === failure) return;
    announced.current = failure;
    if (failure && focused && Platform.OS === 'ios') {
      AccessibilityInfo.announceForAccessibilityWithOptions(name + ' · ' + failure, { queue: true });
    }
  }, [failure, focused, name]);
  const icon = <FileTypeIcon name={name} color={colors.textSecondary} size={iconSize.lg} strokeWidth={iconStroke.regular} />;
  const info = deliveryFileDetail(name, file.size ?? state?.total);
  const percent = state ? percentOf(state) : 0;
  const status = !state ? ''
    : state.phase === 'waiting' ? t('files.browser.downloadWaiting')
    : state.phase === 'paused' ? t('files.browser.downloadPaused')
    : state.phase === 'ready' ? t('files.browser.downloadReady')
    : state.phase === 'downloading' && !state.loaded ? t('files.browser.footerConnecting')
    : failure;
  const progress = isActive(state) && state?.loaded ? percent + '%' : '';
  const detail = [progress, status, state?.phase === 'paused' ? '' : info].filter(Boolean).join(' · ');
  const active = isActive(state);
  const label = active ? t('files.browser.cancelDownload')
    : failure ? t('files.preview.retry')
    : t('files.browser.exportShare');
  const Action = failure ? RotateCw : Share;
  return <View style={styles.row}>
    {!first && <View style={[styles.separator, { backgroundColor: colors.border }]} />}
    <MessageContentOpenButton testID="message.delivery.open" accessibilityLabel={file.title}
      onPress={open ? () => open(file) : undefined} style={styles.file}>
      <View style={[styles.thumbnail, { backgroundColor: colors.surfaceChip }]}>
        {isImage(file) || hasVideoCover(file.url) ? renderThumbnail(file, THUMBNAIL_SIZE, icon) : icon}
      </View>
      <View style={styles.caption}>
        <Text numberOfLines={2} style={[styles.name, { color: colors.textPrimary }]}>{file.title}</Text>
        {!!detail && <Text numberOfLines={state?.phase === 'paused' ? 2 : 1}
          accessibilityLiveRegion={failure ? 'polite' : undefined}
          style={[styles.detail, { color: failure ? colors.errorText : colors.textSecondary }]}>{detail}</Text>}
      </View>
    </MessageContentOpenButton>
    {!!deviceId && <MessageContentOpenButton accessibilityLabel={label + ' ' + name} style={styles.share}
      onPress={() => active ? fileDownloads.cancel(fileDownloadKey(deviceId, file.url)) : onShare(file)}>
      {active ? <ProgressRing percent={percent} />
        : <Action color={colors.textSecondary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
    </MessageContentOpenButton>}
    {!!deviceId && onSave && <MessageContentOpenButton accessibilityLabel={t('files.browser.saveToPhone') + ' ' + name}
      disabled={saveDisabled} busy={saving} style={styles.share} testID="message.delivery.save" onPress={() => onSave(file)}>
      <Download color={colors.textSecondary} size={iconSize.lg} strokeWidth={iconStroke.regular} />
    </MessageContentOpenButton>}
  </View>;
}

export function DeliveredFiles({ files, open, deviceId, renderThumbnail }: {
  files: PayloadToolFile[];
  open?: (file: PayloadToolFile) => void;
  deviceId?: string;
  renderThumbnail: (file: PayloadToolFile, size: number, fallback: ReactNode) => ReactNode;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const focused = useMessageHistoryActive();
  const visibleRef = useRef(false);
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  useEffect(() => {
    visibleRef.current = true;
    return () => { visibleRef.current = false; };
  }, []);
  const [shareFailed, setShareFailed] = useState(false);
  const [batchDone, setBatchDone] = useState<number | null>(null);
  const batchKeys = useRef<string[]>([]);
  const batchRun = useRef<{ cancelled: boolean } | null>(null);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const savingRef = useRef(false);
  const [saveFailed, setSaveFailed] = useState('');
  const saveAvailable = !!nativeFileSave();
  const [expanded, setExpanded] = useState(false);

  const share = async (selection: PayloadToolFile[], onFile?: () => void, run?: { cancelled: boolean }) => {
    if (!deviceId) return;
    setShareFailed(false);
    setSaveFailed('');
    const settled = await Promise.allSettled(selection.map(async file => {
      const claim = await fileDownloads.start({ deviceId, url: file.url, name: nameOf(file), size: file.size });
      onFile?.();
      return claim;
    }));
    const claims = settled.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
    const release = (handedOff: boolean) => claims.forEach((claim: FileDownloadClaim) => claim.release(handedOff));
    const watching = () => visibleRef.current && focusedRef.current && getEffectiveAppState() === 'active';
    if (claims.length < selection.length || sheetOpen || !watching() || run?.cancelled) {
      release(false);
      return;
    }
    sheetOpen = true;
    let handedOff = false;
    try {
      const { presentDeliveredFiles } = await import('./shareDeliveredFiles');
      await presentDeliveredFiles(claims.map(claim => claim.file), () => !watching() || !!run?.cancelled, () => { handedOff = true; });
    } catch (error) {
      const cancelled = error instanceof Error && error.message === 'SHARE_CANCELLED';
      if (visibleRef.current && !cancelled) setShareFailed(true);
    } finally {
      sheetOpen = false;
      release(handedOff);
    }
  };
  const save = async (file: PayloadToolFile) => {
    const saveMethod = nativeFileSave();
    if (!deviceId || !saveMethod || savingRef.current) return;
    const key = fileDownloadKey(deviceId, file.url);
    const name = nameOf(file);
    savingRef.current = true;
    setSavingKey(key);
    setSaveFailed('');
    let claim: FileDownloadClaim | undefined;
    try {
      claim = await fileDownloads.start({ deviceId, url: file.url, name, size: file.size });
      const outcome = await saveMethod(
        claim.file.uri,
        claim.file.name,
        claim.file.mimeType?.trim() || 'application/octet-stream',
      );
      if (outcome !== 'saved' && outcome !== 'cancelled') throw new Error('FILE_SAVE_FAILED');
    } catch (error) {
      const cancelled = error instanceof Error
        && (error.message === FILE_DOWNLOAD_CANCELLED || error.message === 'SHARE_CANCELLED' || error.message === 'FILE_SAVE_CANCELLED');
      if (claim && !cancelled) setSaveFailed(name);
    } finally {
      claim?.release(false);
      savingRef.current = false;
      setSavingKey(current => current === key ? null : current);
    }
  };
  const shareAll = async () => {
    if (!deviceId || batchDone !== null) return;
    batchKeys.current = files.map(file => fileDownloadKey(deviceId, file.url)).filter(key => !isActive(fileDownloads.getState(key)));
    const run = { cancelled: false };
    batchRun.current = run;
    setBatchDone(0);
    await share(files, () => { if (visibleRef.current && !run.cancelled) setBatchDone(done => (done ?? 0) + 1); }, run);
    if (visibleRef.current && batchRun.current === run) setBatchDone(null);
  };
  const cancelAll = () => {
    if (batchRun.current) batchRun.current.cancelled = true;
    for (const key of batchKeys.current) fileDownloads.cancel(key);
    setBatchDone(null);
  };

  const failureText = shareFailed ? t('files.browser.shareFailed') : '';
  const saveFailureText = saveFailed ? saveFailed + ' · ' + t('files.browser.saveFailed') : '';
  const lastFailure = useRef('');
  useEffect(() => {
    if (lastFailure.current === failureText) return;
    lastFailure.current = failureText;
    if (failureText && focused && Platform.OS === 'ios') {
      AccessibilityInfo.announceForAccessibilityWithOptions(failureText, { queue: true });
    }
  }, [failureText, focused]);
  const visible = expanded ? files : files.slice(0, DELIVERY_VISIBLE_LIMIT);
  const toggleLabel = expanded ? t('message.richAnswer.showLess') : t('files.browser.showAll');
  const Toggle = expanded ? ChevronUp : ChevronDown;
  const batch = files.length > 1 && !!deviceId;
  const zip = batch && (!nativeFileShare() || files.length > 20);
  const label = batchDone === null
    ? t('files.browser.shareAll') + ' (' + files.length + ')' + (zip ? ' · ZIP' : '')
    : t('files.browser.cancelDownload') + ' (' + batchDone + '/' + files.length + ')';
  const BatchIcon = batchDone === null ? Share : Square;
  return <View style={[styles.group, { backgroundColor: colors.surfaceElevated, borderColor: colors.border }]}>
    {visible.map((file, index) => {
      const key = deviceId ? fileDownloadKey(deviceId, file.url) : '';
      return <DeliveredFileRow key={file.url} file={file} first={index === 0} deviceId={deviceId}
        open={open} renderThumbnail={renderThumbnail} onShare={selected => void share([selected])}
        onSave={saveAvailable ? selected => void save(selected) : undefined}
        saving={savingKey !== null && savingKey === key} saveDisabled={savingKey !== null} />;
    })}
    {!!saveFailureText && <Text accessibilityLiveRegion="polite" style={[styles.detail, styles.status, { color: colors.errorText }]}>{saveFailureText}</Text>}
    {!!failureText && <Text accessibilityLiveRegion="polite" style={[styles.detail, styles.status, { color: colors.errorText }]}>{failureText}</Text>}
    {(files.length > DELIVERY_VISIBLE_LIMIT || batch) && (
      <View style={[styles.footer, { borderColor: colors.border }]}>
        {files.length > DELIVERY_VISIBLE_LIMIT && (
          <MessageContentOpenButton accessibilityLabel={toggleLabel} onPress={() => setExpanded(value => !value)} style={styles.action}>
            <Text style={[styles.actionLabel, { color: colors.textSecondary }]}>{toggleLabel}</Text>
            <Toggle size={iconSize.sm} color={colors.textSecondary} strokeWidth={iconStroke.regular} />
          </MessageContentOpenButton>
        )}
        {batch && <MessageContentOpenButton accessibilityLabel={label} style={styles.action}
          onPress={batchDone === null ? () => void shareAll() : cancelAll}>
          <BatchIcon color={colors.textSecondary} size={batchDone === null ? iconSize.md : iconSize.sm} strokeWidth={iconStroke.regular} />
          <Text style={[styles.actionLabel, { color: colors.textSecondary }]}>{label}</Text>
        </MessageContentOpenButton>}
      </View>
    )}
  </View>;
}

const styles = StyleSheet.create({
  group: { alignSelf: 'stretch', maxWidth: 440, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.container, paddingLeft: spacing.md, paddingRight: spacing.xs },
  row: { flexDirection: 'row', alignItems: 'center' },
  separator: { position: 'absolute', top: 0, left: THUMBNAIL_SIZE + spacing.md, right: spacing.sm, height: StyleSheet.hairlineWidth },
  file: { flex: 1, flexDirection: 'row', alignItems: 'center', minHeight: 60, paddingVertical: spacing.sm, gap: spacing.md },
  thumbnail: { overflow: 'hidden', borderRadius: radius.control, width: THUMBNAIL_SIZE, height: THUMBNAIL_SIZE, alignItems: 'center', justifyContent: 'center' },
  caption: { flex: 1 },
  name: { fontSize: typeScale.bodySmall, fontWeight: fontWeight.medium, lineHeight: lineHeight.bodySmall },
  detail: { fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontVariant: ['tabular-nums'] },
  status: { paddingVertical: spacing.sm, textAlign: 'center' },
  ring: { width: RING_SIZE, height: RING_SIZE, alignItems: 'center', justifyContent: 'center' },
  share: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  footer: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-evenly', borderTopWidth: StyleSheet.hairlineWidth, marginRight: spacing.sm },
  actionLabel: { flexShrink: 1, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium, textAlign: 'center' },
  action: { paddingHorizontal: spacing.sm, maxWidth: '100%', flexDirection: 'row', minHeight: 44, alignItems: 'center', justifyContent: 'center', gap: spacing.xs },
});
