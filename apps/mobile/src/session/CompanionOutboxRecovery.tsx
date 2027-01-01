import { useLayoutEffect, useRef, useState } from 'react';
import { Alert, ScrollView, StyleSheet } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { ErrorNotice, ErrorNoticeAction } from '@/components/ErrorNotice';
import { companionRecoveryText } from './companionRecoveryScope';
import { recoverOutboxItemsToComposerDraft } from './sessionOutbox';
import type { DurableOutboxRecord } from './durableOutbox';

export function CompanionOutboxRecovery({ records, sourceName, canView, onRecover }: {
  records: readonly DurableOutboxRecord[];
  sourceName(record: DurableOutboxRecord): string | undefined;
  canView(record: DurableOutboxRecord): boolean;
  onRecover(record: DurableOutboxRecord): void;
}) {
  const { t } = useTranslation();
  const prompt = useRef(0);
  const [opened, setOpened] = useState<DurableOutboxRecord | null>(null);
  const visible = records.filter(canView);
  const preview = opened && visible.includes(opened) ? opened : null;
  useLayoutEffect(() => {
    if (opened && !preview) {
      prompt.current++;
      setOpened(null);
    }
  }, [opened, preview]);
  if (!visible.length) return null;

  if (preview) {
    const name = sourceName(preview);
    const location = name
      ? t('session.outbox.companionRecoveryLocationNamed', { name })
      : t('session.outbox.companionRecoveryLocation');
    const plainText = companionRecoveryText(preview);
    const original = plainText || recoverOutboxItemsToComposerDraft([preview.item]).visibleText;
    return (
      <ErrorNotice tone="warning" message={t('session.outbox.companionRecoveryTitle')} description={location}
        actions={<>
          <ErrorNoticeAction label={t('session.common.cancel')} onPress={() => {
            prompt.current++;
            setOpened(null);
          }} />
          {plainText ? (
            <ErrorNoticeAction primary label={t('session.outbox.companionRecoveryCopy')}
              testID="session.companionRecovery.copy" onPress={() => {
                if (!canView(preview)) return;
                const confirmation = ++prompt.current;
                const consume = () => {
                  if (prompt.current !== confirmation) return false;
                  prompt.current++;
                  return true;
                };
                Alert.alert(t('session.outbox.companionRecoveryCopy'), t('session.outbox.companionRecoveryConfirm'), [
                  { text: t('session.common.cancel'), style: 'cancel', onPress: consume },
                  { text: t('session.outbox.companionRecoveryCopy'), onPress: () => {
                    if (consume() && canView(preview)) onRecover(preview);
                  } },
                ]);
              }} />
          ) : null}
        </>}>
        {original ? <ScrollView nestedScrollEnabled style={styles.preview}><Text>{original}</Text></ScrollView> : null}
        {!plainText && <Text>{t('session.outbox.companionRecoveryNoText')}</Text>}
      </ErrorNotice>
    );
  }

  return (
    <ErrorNotice tone="warning" message={t('session.outbox.companionRecoveryTitle')}
      actions={visible.map((record, index) => (
        <ErrorNoticeAction key={record.item.clientId} testID="session.companionRecovery.view"
          label={t('session.outbox.companionRecoveryView', { index: index + 1 })}
          onPress={() => {
            if (canView(record)) setOpened(record);
          }} />
      ))} />
  );
}

const styles = StyleSheet.create({
  preview: { maxHeight: 144 },
});
