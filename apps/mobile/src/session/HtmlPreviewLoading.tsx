import { useEffect, useState } from 'react';
import { ActivityIndicator, Image, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { useTheme } from '@/theme';
import { fontWeight, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { formatByteSize } from './filePreview';
import type { HtmlPreviewProgress } from './mobileHtmlPreview';
import { formatTransferProgress, formatTransferSize } from './transferProgress';

export function HtmlPreviewLoading({ progress, title, poster }: { progress?: HtmlPreviewProgress; title?: string; poster?: string }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setWaiting(true), 200);
    return () => clearTimeout(timer);
  }, []);
  if (!waiting && !progress) return null;
  return <View style={styles.container} testID="filePreview.htmlResourceLoading">
    {poster && <Image source={{ uri: poster }} style={styles.cover} />}
    {title && <Text numberOfLines={2} style={[styles.title, { color: colors.textPrimary }]}>{title}</Text>}
    <ActivityIndicator color={colors.textTertiary} />
    <Text style={[styles.hint, { color: colors.textSecondary }]}>{t('files.preview.fetchingHtmlResources')}</Text>
    {progress ? <>
      {!!progress.name && !title && <Text numberOfLines={1} style={[styles.meta, { color: colors.textTertiary }]}>{progress.name}</Text>}
      {progress.total > 0 ? <Text style={[styles.meta, { color: colors.textTertiary }]}>
        {formatTransferProgress(progress)}{title && progress.loaded > 0 ? '\n' + formatTransferSize(progress) : ''}
      </Text> : progress.loaded > 0 ? <Text style={[styles.meta, { color: colors.textTertiary }]}>
        {formatByteSize(progress.loaded)}
      </Text> : null}
    </> : null}
  </View>;
}

const styles = StyleSheet.create({
  cover: { width: 96, height: 128, borderRadius: radius.container, marginBottom: spacing.sm },
  title: { fontSize: typeScale.title, lineHeight: lineHeight.title, fontWeight: fontWeight.semibold, textAlign: 'center', marginBottom: spacing.sm },
  container: { flex: 1, justifyContent: 'center', alignItems: 'center', gap: spacing.sm, padding: spacing.lg },
  hint: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, textAlign: 'center' },
  meta: { fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, maxWidth: '100%',
    textAlign: 'center', fontVariant: ['tabular-nums'] },
});
