export type TelegramMessageLifecyclePhase =
  | 'created'
  | 'running'
  | 'final-pending'
  | 'final-failed'
  | 'final-sent'
  | 'cleanup-pending'
  | 'complete'
  | 'cancelled';

export interface TelegramFinalIntent {
  readonly deliveryKey: string;
  readonly sequence: number;
  readonly attempt: number;
}

export interface TelegramMessageLifecycle {
  readonly roundId: string;
  readonly phase: TelegramMessageLifecyclePhase;
  readonly progressOpen: boolean;
  acceptProgress(): boolean;
  beginFinal(): TelegramFinalIntent | null;
  markFinalSent(intent: TelegramFinalIntent): boolean;
  markFinalFailed(intent: TelegramFinalIntent): boolean;
  beginCleanup(): boolean;
  finishCleanup(): boolean;
  cancel(): boolean;
}

let nextRoundNumber = 0;

function defaultRoundId(): string {
  nextRoundNumber += 1;
  return `telegram-round-${nextRoundNumber}`;
}

export function createTelegramMessageLifecycle(roundId = defaultRoundId()): TelegramMessageLifecycle {
  let currentPhase: TelegramMessageLifecyclePhase = 'created';
  let progressOpen = true;
  let sequence = 0;
  let finalIntent: TelegramFinalIntent | null = null;

  const sameIntent = (intent: TelegramFinalIntent): boolean =>
    finalIntent !== null && intent.deliveryKey === finalIntent.deliveryKey;

  return {
    roundId,
    get phase() {
      return currentPhase;
    },
    get progressOpen() {
      return progressOpen;
    },
    acceptProgress(): boolean {
      if (!progressOpen || currentPhase === 'cancelled' || currentPhase === 'complete') {
        return false;
      }
      if (currentPhase === 'created') currentPhase = 'running';
      return true;
    },
    beginFinal(): TelegramFinalIntent | null {
      if (
        currentPhase === 'cancelled' ||
        currentPhase === 'complete' ||
        currentPhase === 'cleanup-pending' ||
        currentPhase === 'final-sent'
      ) {
        return null;
      }
      progressOpen = false;
      if (finalIntent === null) {
        sequence += 1;
        finalIntent = {
          deliveryKey: `${roundId}:final`,
          sequence,
          attempt: 1,
        };
        currentPhase = 'final-pending';
        return finalIntent;
      }
      if (currentPhase === 'final-pending') return finalIntent;
      if (currentPhase === 'final-failed') {
        finalIntent = { ...finalIntent, attempt: finalIntent.attempt + 1 };
        currentPhase = 'final-pending';
        return finalIntent;
      }
      return null;
    },
    markFinalSent(intent: TelegramFinalIntent): boolean {
      if (
        !sameIntent(intent) ||
        finalIntent?.attempt !== intent.attempt ||
        currentPhase !== 'final-pending'
      ) {
        return false;
      }
      currentPhase = 'final-sent';
      return true;
    },
    markFinalFailed(intent: TelegramFinalIntent): boolean {
      if (
        !sameIntent(intent) ||
        finalIntent?.attempt !== intent.attempt ||
        currentPhase !== 'final-pending'
      ) {
        return false;
      }
      currentPhase = 'final-failed';
      return true;
    },
    beginCleanup(): boolean {
      if (currentPhase !== 'final-sent') return false;
      currentPhase = 'cleanup-pending';
      return true;
    },
    finishCleanup(): boolean {
      if (currentPhase === 'complete') return true;
      if (currentPhase !== 'cleanup-pending') return false;
      currentPhase = 'complete';
      return true;
    },
    cancel(): boolean {
      if (currentPhase === 'final-sent' || currentPhase === 'complete') return false;
      progressOpen = false;
      currentPhase = 'cancelled';
      return true;
    },
  };
}
