import { useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import type { StyleProp, ViewStyle } from 'react-native';

import { ErrorNotice } from '@/components/ErrorNotice';
import { remoteSessionStore } from './remoteSessionStore';

export function SessionImageOmissionNotice({ deviceId, sessionId, style }: {
  deviceId?: string;
  sessionId: string;
  style?: StyleProp<ViewStyle>;
}) {
  const { t } = useTranslation();
  const notice = useSyncExternalStore(
    remoteSessionStore.subscribe,
    () => remoteSessionStore.getImageAttachmentOmission(sessionId, deviceId),
  );
  if (!notice) return null;
  return (
    <ErrorNotice
      accessibilityLiveRegion="polite"
      accessibilityRole="alert"
      dismissLabel={t('session.tail.dismissNotice')}
      message={t('composer.upload.imageOmitted')}
      onDismiss={() => remoteSessionStore.dismissImageAttachmentOmission(sessionId, deviceId, notice)}
      style={style}
      testID="session.imageOmissionNotice"
      tone="neutral"
    />
  );
}
