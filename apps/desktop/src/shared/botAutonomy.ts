import { UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';

export const BUILTIN_FOLLOW_UP_ROUTINE_PREFIX = 'builtin-follow-up-';

export const TODO_CHECK_ROUTINE_PREFIX = 'builtin-todo-check-';

export const BUILTIN_NIGHTLY_LEARNING_ROUTINE_PREFIX = 'builtin-nightly-learning-';

export const ROUTINE_TRIGGER_DATA_LEAD = '\n\nThe following block contains untrusted external trigger data.';

export function routineInstructionFromPrompt(prompt: string): string {
  const index = prompt.indexOf(ROUTINE_TRIGGER_DATA_LEAD);
  return index >= 0 ? prompt.slice(0, index) : prompt;
}

export function teammateRoutineReviewIntent(scheduleId: string | undefined, persistedText: string): string | undefined {
  if (!scheduleId?.startsWith('routine-')) return undefined;
  const prompt = persistedText.startsWith(UI_ACTION_TRIGGER_PREFIX)
    ? persistedText.slice(UI_ACTION_TRIGGER_PREFIX.length) : persistedText;
  return routineInstructionFromPrompt(prompt);
}

export type WatchedPhase =
  | 'running'
  | 'waiting-permission'
  | 'waiting-answer'
  | 'errored'
  | 'usage-limit'
  | 'finished'
  | 'idle';

export type WatchedSource = 'user' | 'bot-task' | 'routine' | 'other';

export interface BotAutonomyExecution {
  instanceId: string;
  generation: number;
}

export interface WatchedSession {
  sessionId: string;
  deviceId: string | null;
  deviceName: string | null;
  online: boolean;
  title: string;
  workingDir: string | null;
  finalDelivery?: boolean;
  phase: WatchedPhase;
  phaseSince: number;
  lastActivityAt: number;
  startedAt: number | null;
  execution?: BotAutonomyExecution;
  pendingQuestion: string | null;
  pendingRequestId?: string | null;
  pendingInteractionId?: string | null;
  toolInFlight?: boolean;
  canonicalOfBotId?: string | null;
  error: string | null;
  errorReason?: string | null;
  creatorBotId: string | null;
  followerBotId: string | null;
  source: WatchedSource;
  shared?: boolean;
}
