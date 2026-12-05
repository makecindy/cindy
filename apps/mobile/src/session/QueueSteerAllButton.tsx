import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { useThemedStyles, type ThemeColors, lineHeight, fontWeight } from '@/theme';
import { radius, spacing, typeScale } from '@/theme/tokens';
import { SheetModal } from './SheetModal';
import type { InputProjection } from './types';
import { syntheticTriggerKind } from '@cindy/maker-shared/synthetic-trigger';
import { isHiddenPendingQueueClientId, queueItemVisibleText } from '@cindy/maker-shared/queue';
import type { QueueSteerPreview, QueueSteerResult } from '@cindy/maker-shared/queue';

export interface QueueSteerActions {
  preview(): Promise<QueueSteerPreview>;
  execute(token: string, ids: string[]): Promise<QueueSteerResult>;
  notice(message: string): void;
}
export function QueueSteerAllButton({ projection, actions, disabled, permissionMode, onRetain }: { projection: InputProjection; actions: QueueSteerActions; disabled: boolean; permissionMode?: string | null; onRetain: (running: boolean) => void }) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const [previewQueue, setPreviewQueue] = useState(projection.pendingQueue);
  const [preview, setPreview] = useState<QueueSteerPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const open = async () => {
    onRetain(true);
    setBusy(true);
    const rows = projection.pendingQueue.filter(row => row.origin?.kind === 'session');
    setPreviewQueue(projection.pendingQueue);
    try {
      const result = await actions.preview();
      setPreview({ ...result, rows: result.rows.filter((row) => rows.some((entry) => entry.clientId === row.clientId)) });
    }
    catch { onRetain(false); actions.notice(t('message.queue.steerAllError')); }
    finally { setBusy(false); }
  };
  const eligible = preview?.rows.filter((row) => !row.reason) ?? [];
  const remaining = preview?.rows.filter((row) => row.reason) ?? [];
  const otherSourceCount = previewQueue.filter((row) => row.origin?.kind !== 'session' && !isHiddenPendingQueueClientId(row.clientId)).length;
  const textFor = (id: string) => {
    const row = previewQueue.find((item) => item.clientId === id);
    if (!row) return '';
    if (syntheticTriggerKind(row.text) || preview?.rows.find((item) => item.clientId === id)?.reason === 'synthetic') return t('message.queue.systemInstruction');
    return queueItemVisibleText(row);
  };
  const confirm = async () => {
    if (!preview?.token || busy) return;
    setBusy(true);
    onRetain(true);
    try {
      const result = await actions.execute(preview.token, eligible.map((row) => row.clientId));
      setPreview(null);
      if (result.remaining) actions.notice(t('message.queue.steerAllResult', { ...result }));
    } catch { actions.notice(t('message.queue.steerAllError')); }
    finally { setBusy(false); setPreview(null); onRetain(false); }
  };
  const close = () => { if (!busy) { setPreview(null); onRetain(false); } };
  return <>
    <Pressable style={styles.button} accessibilityHint={t('message.queue.steerAllHint')} disabled={busy || disabled} onPress={() => void open()}><Text style={styles.title}>{t('message.queue.steerAll')}</Text></Pressable>
    <SheetModal nativePresentation visible={preview !== null} onBackdropPress={close} onRequestClose={close}>
      <View style={styles.surface}>
        <ScrollView>
          <Text style={styles.title}>{t('message.queue.steerAllIncluded', { count: eligible.length })}</Text>
          {eligible.map((row) => <Text key={row.clientId} style={styles.body} numberOfLines={2}>{textFor(row.clientId)}</Text>)}
          <Text style={styles.title}>{t('message.queue.steerAllExcluded', { count: remaining.length + otherSourceCount })}</Text>
          {remaining.map((row) => <View key={row.clientId}>
            <Text style={styles.body} numberOfLines={2}>{textFor(row.clientId)}</Text>
            <Text style={styles.body}>{t('message.queue.steerAllReason.' + row.reason)}</Text>
          </View>)}
          {otherSourceCount > 0 && <Text style={styles.body}>{t('message.queue.steerAllOtherSources', { count: otherSourceCount })}</Text>}
          {permissionMode === 'auto' && eligible.length >= 2 && (
            <Text style={styles.notice}>{t('message.queue.steerAllAutoReviewNotice')}</Text>
          )}
        </ScrollView>
        <Pressable style={styles.button} disabled={busy || disabled || !preview?.token || eligible.length < 2} onPress={() => void confirm()}><Text style={styles.title}>{t('message.queue.steerAllConfirm', { count: eligible.length })}</Text></Pressable>
      </View>
    </SheetModal>
  </>;
}
const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  button: { minHeight: 44, alignSelf: 'flex-end', justifyContent: 'center', paddingHorizontal: spacing.md, borderRadius: radius.pill },
  surface: { maxHeight: '75%', padding: spacing.lg, backgroundColor: colors.surfaceElevated, borderTopLeftRadius: radius.container, borderTopRightRadius: radius.container },
  title: { fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.semibold, color: colors.textPrimary },
  notice: { marginTop: spacing.md, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, color: colors.textSecondary },
  body: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, color: colors.textSecondary },
});
