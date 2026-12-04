import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { useThemedStyles, type ThemeColors, lineHeight, fontWeight } from '@/theme';
import { radius, spacing, typeScale } from '@/theme/tokens';
import { SheetModal } from './SheetModal';
import type { InputProjection } from './types';
import { stripChatQuoteMarkerLines } from '@cindy/maker-shared/chat-quotes';
import { syntheticTriggerKind } from '@cindy/maker-shared/synthetic-trigger';
import { queueItemVisibleText } from '@cindy/maker-shared/queue';
import type { QueueSteerPreview, QueueSteerResult } from '@cindy/maker-shared/queue';

export interface QueueSteerActions {
  preview(): Promise<QueueSteerPreview>;
  execute(token: string, ids: string[]): Promise<QueueSteerResult>;
  notice(message: string): void;
  pendingRows?: readonly { clientId: string; text: string }[];
}
export function QueueSteerAllButton({ projection, actions, disabled, onRetain }: { projection: InputProjection; actions: QueueSteerActions; disabled: boolean; onRetain: (running: boolean) => void }) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const [previewPending, setPreviewPending] = useState<readonly { clientId: string; text: string }[]>([]);
  const [previewQueue, setPreviewQueue] = useState(projection.pendingQueue);
  const [preview, setPreview] = useState<QueueSteerPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const open = async () => {
    onRetain(true);
    setBusy(true);
    const rows = [...projection.pendingQueue];
    setPreviewQueue(rows);
    const pending = [...(actions.pendingRows ?? [])].filter((row) => !rows.some((entry) => entry.clientId === row.clientId));
    setPreviewPending(pending);
    try {
      const result = await actions.preview();
      setPreview({ ...result, rows: [
        ...result.rows.filter((row) => rows.some((entry) => entry.clientId === row.clientId)),
        ...pending.map((row) => ({ clientId: row.clientId, reason: 'pending' as const })),
      ] });
    }
    catch { onRetain(false); actions.notice(t('message.queue.steerAllError')); }
    finally { setBusy(false); }
  };
  const eligible = preview?.rows.filter((row) => !row.reason) ?? [];
  const remaining = preview?.rows.filter((row) => row.reason) ?? [];
  const textFor = (id: string) => {
    const row = previewQueue.find((item) => item.clientId === id);
    if (!row) return stripChatQuoteMarkerLines(previewPending.find((item) => item.clientId === id)?.text ?? '');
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
    <Pressable style={styles.button} disabled={busy || disabled} onPress={() => void open()}><Text style={styles.title}>{t('message.queue.steerAll')}</Text></Pressable>
    <SheetModal nativePresentation visible={preview !== null} onBackdropPress={close} onRequestClose={close}>
      <View style={styles.surface}>
        <ScrollView>
          <Text style={styles.title}>{t('message.queue.steerAllIncluded', { count: eligible.length })}</Text>
          {eligible.map((row) => <Text key={row.clientId} style={styles.body} numberOfLines={2}>{textFor(row.clientId)}</Text>)}
          <Text style={styles.title}>{t('message.queue.steerAllExcluded', { count: remaining.length })}</Text>
          {remaining.map((row) => <View key={row.clientId}>
            <Text style={styles.body} numberOfLines={2}>{textFor(row.clientId)}</Text>
            <Text style={styles.body}>{t('message.queue.steerAllReason.' + row.reason)}</Text>
          </View>)}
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
  body: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, color: colors.textSecondary },
});
