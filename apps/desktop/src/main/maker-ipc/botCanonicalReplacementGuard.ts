export interface BotCanonicalReplacementActivity {
  turnRunning: boolean;
  backgroundTaskCount: number;
  trackedTurn: boolean;
  leasedTurn: boolean;
  pendingInteraction: boolean;
}

export function isBotCanonicalReplacementBusy(
  activity: BotCanonicalReplacementActivity,
): boolean {
  return (
    activity.turnRunning ||
    activity.backgroundTaskCount > 0 ||
    activity.trackedTurn ||
    activity.leasedTurn ||
    activity.pendingInteraction
  );
}
