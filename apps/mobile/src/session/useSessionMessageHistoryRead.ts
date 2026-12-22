import { useState } from 'react';
import type { MessageHistoryRead } from './sessionEmptyState';

export function useSessionMessageHistoryRead({
  deviceId,
  sessionId,
  notificationResponse,
  subscriptionIdentity,
}: {
  deviceId: string;
  sessionId: string;
  notificationResponse: string | null;
  subscriptionIdentity: string;
}) {
  const visitKey = JSON.stringify([deviceId, sessionId, notificationResponse]);
  const initialHistoryRead: MessageHistoryRead | null = notificationResponse === null
    ? null : { key: subscriptionIdentity, synced: false };
  const [previousVisitKey, setPreviousVisitKey] = useState(visitKey);
  const [historyRead, setHistoryRead] = useState(initialHistoryRead);
  if (previousVisitKey !== visitKey) {
    setPreviousVisitKey(visitKey);
    setHistoryRead(initialHistoryRead);
  }
  return [historyRead, setHistoryRead] as const;
}
