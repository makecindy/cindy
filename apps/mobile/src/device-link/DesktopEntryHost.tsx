import { useEffect, useRef } from 'react';
import { useRouter } from 'expo-router';

import {
  consumeDesktopEntryIntent,
  useDesktopEntryIntent,
} from '@/device-link/desktopEntryIntent';
import {
  NEW_SESSION_ORIGIN_PARAM,
  WIDGET_NEW_SESSION_ORIGIN,
} from '@/session/newSessionOrigin';
import { useEntryWidgetSync } from './useEntryWidgetSync';

export function DesktopEntryHost({ ready }: { ready: boolean }) {
  const intent = useDesktopEntryIntent();
  const router = useRouter();
  const consumed = useRef(0);
  useEntryWidgetSync(ready);

  useEffect(() => {
    if (!ready || !intent || intent.id === consumed.current) return;
    consumed.current = intent.id;
    const link = intent.link;
    consumeDesktopEntryIntent(intent.id);
    if (!link) return;
    if (link.kind === 'new-task') {
      router.push({
        pathname: '/sessions/new',
        params: { [NEW_SESSION_ORIGIN_PARAM]: WIDGET_NEW_SESSION_ORIGIN },
      });
      return;
    }
    router.push({
      pathname: '/sessions/[sessionId]',
      params: {
        sessionId: link.sessionId,
        deviceId: link.deviceId,
        resourceCollectionId: link.collectionId,
        resourceId: link.companionId,
        resourceKind: 'bot',
      },
    });
  }, [intent, ready, router]);

  return null;
}
