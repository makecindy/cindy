import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Platform, StyleSheet, View } from 'react-native';
import { Text } from '@/components/AppText';
import { useTranslation } from 'react-i18next';
import { Share } from 'lucide-react-native';
import type { PayloadToolFile } from '@cindy/maker-shared/payload-summary';
import { FileTypeIcon } from '@/components/FileTypeIcon';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme } from '@/theme';
import { isMediaTransferCancelled, mediaTransferFailureKey } from './attachmentFailure';
import { MessageContentOpenButton } from './MessageContentOpenButton';
import { useMessageHistoryActive } from './messageHistoryActivity';
import { formatRemoteMediaSize, type ResolveRemoteMediaFn } from './remoteMedia';
import { nativeFileShare } from './nativeFileShare';

export function DeliveredFiles({ files, open, resolve }: {
  files: PayloadToolFile[];
  open?: (file: PayloadToolFile) => void;
  resolve?: ResolveRemoteMediaFn;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const focused = useMessageHistoryActive();
  const request = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ name: string; key: ReturnType<typeof mediaTransferFailureKey> } | null>(null);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => () => request.current?.abort(), []);
  const share = async (selection: PayloadToolFile[]) => {
    if (request.current || !resolve) return;
    const controller = new AbortController();
    request.current = controller;
    setFailed(null);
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
    } catch (error) {
      if (!controller.signal.aborted && !isMediaTransferCancelled(error)) {
        setFailed({
          name: selection[current]?.name ?? selection[current]?.title ?? '',
          key: mediaTransferFailureKey(error, 'files.browser.shareFailed'),
        });
      }
    } finally {
      if (!controller.signal.aborted) setProgress(null);
      request.current = null;
    }
  };
  const failureText = failed ? failed.name + ' · ' + t(failed.key) : '';
  const lastFailure = useRef('');
  useEffect(() => {
    if (lastFailure.current === failureText) return;
    lastFailure.current = failureText;
    if (failureText && focused && Platform.OS === 'ios') {
      AccessibilityInfo.announceForAccessibilityWithOptions(failureText, { queue: true });
    }
  }, [failureText, focused]);
  const visible = expanded ? files : files.slice(0, 5);
  const batch = files.length > 1 && resolve;
  const zip = batch && (!nativeFileShare() || files.length > 20);
  const label = t('files.browser.shareAll') + ' (' + files.length + ')' + (zip ? ' · ZIP' : '');
  return <View style={[styles.group, { backgroundColor: colors.surfaceElevated, borderColor: colors.border }]}>
    {visible.map((file, index) => {
      const name = file.name || file.title;
      const detail = [file.title !== name ? name : name.split('.').pop()?.toUpperCase(), formatRemoteMediaSize(file.size ?? 0)].filter(Boolean).join(' · ');
      return <View key={file.url} style={[styles.row, { borderColor: colors.border, borderTopWidth: index ? StyleSheet.hairlineWidth : 0 }]}>
        <MessageContentOpenButton testID="message.delivery.open" accessibilityLabel={file.title}
          onPress={open ? () => open(file) : undefined} style={styles.file}>
          <FileTypeIcon name={name} color={colors.textSecondary} size={iconSize.lg} strokeWidth={iconStroke.regular} />
          <View style={styles.caption}>
            <Text numberOfLines={2} style={[styles.name, { color: colors.textPrimary }]}>{file.title}</Text>
            <Text numberOfLines={1} style={[styles.detail, { color: colors.textSecondary }]}>{detail}</Text>
          </View>
        </MessageContentOpenButton>
        {resolve && <MessageContentOpenButton accessibilityLabel={t('files.browser.exportShare') + ' ' + name}
          disabled={progress !== null} busy={progress !== null} style={styles.share} onPress={() => void share([file])}>
          <Share color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
        </MessageContentOpenButton>}
      </View>;
    })}
    {visible.length < files.length && <MessageContentOpenButton accessibilityLabel={t('files.browser.showAll')}
      onPress={() => setExpanded(true)} style={styles.action}>
      <Text style={[styles.name, { color: colors.textPrimary }]}>{t('files.browser.showAll')} ({files.length})</Text>
    </MessageContentOpenButton>}
    {!!failureText && <Text accessibilityLiveRegion="polite" style={[styles.detail, styles.status, { color: colors.errorText }]}>{failureText}</Text>}
    {progress ? <Text accessibilityLiveRegion="polite" style={[styles.detail, styles.status, { color: colors.textSecondary }]}>
      {t('files.browser.exporting')} {progress}
    </Text> : batch && progress === null ? <MessageContentOpenButton accessibilityLabel={label}
      style={[styles.action, { borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.border }]} onPress={() => void share(files)}>
      <Share color={colors.textPrimary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
      <Text style={[styles.name, { color: colors.textPrimary }]}>{label}</Text>
    </MessageContentOpenButton> : null}
  </View>;
}

const styles = StyleSheet.create({
  group: { alignSelf: 'stretch', maxWidth: 440, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.container, paddingHorizontal: spacing.md },
  row: { flexDirection: 'row', alignItems: 'center' },
  file: { flex: 1, flexDirection: 'row', alignItems: 'center', minHeight: 56, paddingVertical: spacing.sm, gap: spacing.sm },
  caption: { flex: 1, gap: 2 },
  name: { fontSize: typeScale.body, fontWeight: fontWeight.medium, lineHeight: lineHeight.body },
  detail: { fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontVariant: ['tabular-nums'] },
  status: { paddingVertical: spacing.sm, textAlign: 'center' },
  share: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  action: { flexDirection: 'row', minHeight: 46, alignItems: 'center', justifyContent: 'center', gap: spacing.xs },
});
