import { useTranslation } from 'react-i18next';
import { CompanionThreadPinButton } from './CompanionThreadPinButton';
import { useTopicPinWriter } from './topicPin';
import { useShownPinnedAt } from './topicPinState';
import type { RemoteSession } from './types';

export function CompanionThreadPin({ deviceId, session, online }: {
  deviceId: string;
  session: Pick<RemoteSession, 'id' | 'pinnedAt'>;
  online: boolean;
}) {
  const { t } = useTranslation();
  const setPinned = useTopicPinWriter(deviceId);
  const pinned = useShownPinnedAt(deviceId)(session.id, session.pinnedAt) !== null;
  return (
    <CompanionThreadPinButton pinned={pinned} disabled={!online}
      label={t(pinned ? 'session.menu.unpin' : 'session.menu.pin')}
      onPress={() => setPinned(session.id, !pinned)} />
  );
}
