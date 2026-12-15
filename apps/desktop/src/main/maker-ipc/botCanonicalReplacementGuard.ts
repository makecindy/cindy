export interface BotCanonicalReplacementActivity {
  turnRunning: boolean;
  backgroundTaskCount: number;
  trackedTurn: boolean;
  leasedTurn: boolean;
  pendingInteraction: boolean;
  pendingQueuedInput?: boolean;
  queueStateUnavailable?: boolean;
}

export function isBotCanonicalReplacementBusy(
  activity: BotCanonicalReplacementActivity,
): boolean {
  return (
    activity.turnRunning ||
    activity.backgroundTaskCount > 0 ||
    activity.trackedTurn ||
    activity.leasedTurn ||
    activity.pendingInteraction ||
    activity.pendingQueuedInput === true ||
    activity.queueStateUnavailable === true
  );
}
