import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AccessibilityInfo, Platform, StyleSheet, View } from 'react-native';
import { Text } from '@/components/AppText';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronUp, Download, Share } from 'lucide-react-native';
import { DELIVERY_VISIBLE_LIMIT, deliveryFileDetail } from '@cindy/maker-shared';
import { attachmentPreviewKind } from '@cindy/maker-shared/attachment-preview';
import type { PayloadToolFile } from '@cindy/maker-shared/payload-summary';
import { FileTypeIcon } from '@/components/FileTypeIcon';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme } from '@/theme';
import { MessageContentOpenButton } from './MessageContentOpenButton';
import { useMessageHistoryActive } from './messageHistoryActivity';
import type { ResolveRemoteMediaFn } from './remoteMedia';
import { nativeFileShare } from './nativeFileShare';
import { nativeFileSave } from './nativeFileSave';
import type { StagedDeliveredFile } from './shareDeliveredFiles';

const THUMBNAIL_SIZE = 36;

const isImage = (file: PayloadToolFile) => attachmentPreviewKind(file.name || file.title) === 'image';

export function DeliveredFiles({ files, open, resolve, renderThumbnail }: {
  files: PayloadToolFile[];
  open?: (file: PayloadToolFile) => void;
  resolve?: ResolveRemoteMediaFn;
  renderThumbnail: (file: PayloadToolFile, size: number, fallback: ReactNode) => ReactNode;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const focused = useMessageHistoryActive();
  const request = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [savingUrl, setSavingUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState('');
  const [saveFailed, setSaveFailed] = useState('');
  const retryFiles = useRef<PayloadToolFile[]>([]);
  const [expanded, setExpanded] = useState(false);
  const saveAvailable = !!nativeFileSave();
  useEffect(() => () => request.current?.abort(), []);
  const share = async (selection: PayloadToolFile[]) => {
    if (request.current || !resolve) return;
    const controller = new AbortController();
    request.current = controller;
    setFailed('');
    setSaveFailed('');
    retryFiles.current = selection;
    let current = 0;
    let presenting = false;
    try {
      const { shareDeliveredFiles } = await import('./shareDeliveredFiles');
      await shareDeliveredFiles(selection, resolve, controller.signal, (index, fraction) => {
        if (request.current !== controller || controller.signal.aborted || presenting) return;
        current = index;
        setProgress((index + 1) + '/' + selection.length +
          (fraction === undefined ? '' : ' · ' + Math.round(100 * fraction) + '%'));
      }, () => {
        presenting = true;
        if (!controller.signal.aborted) setProgress('');
      });
    } catch {
      if (!controller.signal.aborted) setFailed(selection[current]?.name ?? selection[current]?.title ?? '');
    } finally {
      if (!controller.signal.aborted) setProgress(null);
      request.current = null;
    }
  };
  const save = async (file: PayloadToolFile) => {
    const saveMethod = nativeFileSave();
    if (request.current || !resolve || !saveMethod) return;
    const controller = new AbortController();
    request.current = controller;
    const name = file.name || file.title;
    setFailed('');
    setSaveFailed('');
    setSavingUrl(file.url);
    let staged: StagedDeliveredFile | undefined;
    try {
      const { stageDeliveredFileForSave } = await import('./shareDeliveredFiles');
      staged = await stageDeliveredFileForSave(file, resolve, controller.signal, (loaded, total) => {
        if (request.current !== controller || controller.signal.aborted) return;
        setProgress('1/1' + (total > 0 ? ' · ' + Math.round(100 * Math.min(1, loaded / total)) + '%' : ''));
      });
      if (controller.signal.aborted) return;
      setProgress(null);
      const outcome = await saveMethod(staged.uri, staged.name, staged.mimeType);
      if (outcome !== 'saved' && outcome !== 'cancelled') throw new Error('FILE_SAVE_FAILED');
    } catch (error) {
      const cancelled = error instanceof Error && (error.message === 'SHARE_CANCELLED' || error.message === 'DOWNLOAD_CANCELLED');
      if (!controller.signal.aborted && !cancelled) setSaveFailed(name);
    } finally {
      staged?.discard();
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) {
        setProgress(null);
        setSavingUrl(null);
      }
    }
  };
  const failureText = failed ? failed + ' · ' + t('files.browser.shareFailed') : '';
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
  const batch = files.length > 1 && resolve;
  const zip = batch && (!nativeFileShare() || files.length > 20);
  const label = t('files.browser.shareAll') + ' (' + files.length + ')' + (zip ? ' · ZIP' : '');
  return <View style={[styles.group, { backgroundColor: colors.surfaceElevated, borderColor: colors.border }]}>
    {visible.map((file, index) => {
      const name = file.name || file.title;
      const detail = deliveryFileDetail(name, file.size);
      const icon = <FileTypeIcon name={name} color={colors.textSecondary} size={iconSize.lg} strokeWidth={iconStroke.regular} />;
      return <View key={file.url} style={styles.row}>
        {index > 0 && <View style={[styles.separator, { backgroundColor: colors.border }]} />}
        <MessageContentOpenButton testID="message.delivery.open" accessibilityLabel={file.title}
          onPress={open ? () => open(file) : undefined} style={styles.file}>
          <View style={[styles.thumbnail, { backgroundColor: colors.surfaceChip }]}>
            {isImage(file) ? renderThumbnail(file, THUMBNAIL_SIZE, icon) : icon}
          </View>
          <View style={styles.caption}>
            <Text numberOfLines={2} style={[styles.name, { color: colors.textPrimary }]}>{file.title}</Text>
            {!!detail && <Text numberOfLines={1} style={[styles.detail, { color: colors.textSecondary }]}>{detail}</Text>}
          </View>
        </MessageContentOpenButton>
        {resolve && <MessageContentOpenButton accessibilityLabel={t('files.browser.exportShare') + ' ' + name}
          disabled={progress !== null || savingUrl !== null} busy={progress !== null && savingUrl === null} style={styles.share} onPress={() => void share([file])}>
          <Share color={colors.textSecondary} size={iconSize.lg} strokeWidth={iconStroke.regular} />
        </MessageContentOpenButton>}
        {resolve && saveAvailable && <MessageContentOpenButton accessibilityLabel={t('files.browser.saveToPhone') + ' ' + name}
          disabled={progress !== null || savingUrl !== null} busy={savingUrl === file.url} style={styles.share} testID="message.delivery.save" onPress={() => void save(file)}>
          <Download color={colors.textSecondary} size={iconSize.lg} strokeWidth={iconStroke.regular} />
        </MessageContentOpenButton>}
      </View>;
    })}
    {!!saveFailureText && <Text accessibilityLiveRegion="polite" style={[styles.detail, styles.status, { color: colors.errorText }]}>{saveFailureText}</Text>}
    {!!failureText && <View style={styles.row}>
      <Text accessibilityLiveRegion="polite" style={[styles.detail, styles.caption, { color: colors.errorText }]}>{failureText}</Text>
      <MessageContentOpenButton accessibilityLabel={t('files.preview.retry')} style={styles.action}
        onPress={() => void share(retryFiles.current)}>
        <Text style={[styles.actionLabel, { color: colors.textPrimary }]}>{t('files.preview.retry')}</Text>
      </MessageContentOpenButton>
    </View>}
    {progress ? <Text accessibilityLiveRegion="polite" style={[styles.detail, styles.status, { color: colors.textSecondary }]}>
      {t('files.browser.exporting')} {progress}
    </Text> : (files.length > DELIVERY_VISIBLE_LIMIT || batch) && progress === null ? (
      <View style={[styles.footer, { borderColor: colors.border }]}>
        {files.length > DELIVERY_VISIBLE_LIMIT && (
          <MessageContentOpenButton accessibilityLabel={toggleLabel} onPress={() => setExpanded(value => !value)} style={styles.action}>
            <Text style={[styles.actionLabel, { color: colors.textSecondary }]}>{toggleLabel}</Text>
            <Toggle size={iconSize.sm} color={colors.textSecondary} strokeWidth={iconStroke.regular} />
          </MessageContentOpenButton>
        )}
        {batch && <MessageContentOpenButton accessibilityLabel={label} style={styles.action} onPress={() => void share(files)}>
          <Share color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
          <Text style={[styles.actionLabel, { color: colors.textSecondary }]}>{label}</Text>
        </MessageContentOpenButton>}
      </View>
    ) : null}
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
  share: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  footer: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-evenly', borderTopWidth: StyleSheet.hairlineWidth, marginRight: spacing.sm },
  actionLabel: { flexShrink: 1, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium, textAlign: 'center' },
  action: { paddingHorizontal: spacing.sm, maxWidth: '100%', flexDirection: 'row', minHeight: 44, alignItems: 'center', justifyContent: 'center', gap: spacing.xs },
});
