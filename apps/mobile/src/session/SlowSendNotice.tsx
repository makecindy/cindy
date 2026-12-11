import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { ComposerActivityPill, makeComposerActivityPillStyles } from '@/session/ComposerActivityPill';
import { useThemedStyles } from '@/theme';

export type SlowSendPhase = 'preparing' | 'uploading' | 'connecting' | 'checkingModel' | 'creating' | 'sending';
export const SLOW_SEND_NOTICE_DELAY_MS = 8_000;

export function useSlowSendVisible(startedAt: number | null): boolean {
  const [visibleFor, setVisibleFor] = useState<number | null>(null);
  useEffect(() => {
    setVisibleFor(null);
    if (startedAt === null) return;
    const timer = setTimeout(() => setVisibleFor(startedAt), Math.max(0, startedAt + SLOW_SEND_NOTICE_DELAY_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [startedAt]);
  return startedAt !== null && visibleFor === startedAt;
}

export function SlowSendNotice({ startedAt, phase }: { startedAt: number | null; phase: SlowSendPhase }) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeComposerActivityPillStyles);
  const visible = useSlowSendVisible(startedAt);
  if (!visible) return null;
  return (
    <View pointerEvents="none" style={styles.composerActivityStatus} testID="session.slowSendNotice">
      <ComposerActivityPill label={t(`session.new.slowSend.${phase}`)} live />
    </View>
  );
}
