import { throwIpcError } from '../utils/ipcValidate.js';

type BotCanonicalReplacementOperation<T> = () => Promise<T>;
type BotCanonicalReplacementCoordinator = <T>(
  sessionId: string,
  operation: BotCanonicalReplacementOperation<T>,
) => Promise<T>;

export interface BotCanonicalReplacementHooks {
  assertIdleBeforeCommit?: (sessionId: string) => Promise<void>;
  assertIdlePreSendSync?: (sessionId: string) => void;
  onReplaced?: (sessionId: string) => void;
}

let coordinator: BotCanonicalReplacementCoordinator = async (_sessionId, operation) =>
  operation();
let hooks: BotCanonicalReplacementHooks = {};
const activeReplacementFences = new Map<string, number>();

export function configureBotCanonicalReplacementCoordinator(
  next: BotCanonicalReplacementCoordinator,
  nextHooks: BotCanonicalReplacementHooks = {},
): void {
  coordinator = next;
  hooks = nextHooks;
}

export function coordinateBotCanonicalReplacement<T>(
  sessionId: string,
  operation: BotCanonicalReplacementOperation<T>,
): Promise<T> {
  return coordinator(sessionId, operation);
}

export async function assertBotCanonicalReplacementBeforeCommit(
  sessionId: string,
): Promise<void> {
  await hooks.assertIdleBeforeCommit?.(sessionId);
}

export function assertBotCanonicalReplacementPreSendSync(
  sessionId: string,
): void {
  hooks.assertIdlePreSendSync?.(sessionId);
}

export function notifyBotCanonicalReplacementCommitted(
  sessionId: string,
): void {
  hooks.onReplaced?.(sessionId);
}

export function beginBotCanonicalReplacementInputFence(sessionId: string): () => void {
  activeReplacementFences.set(sessionId, (activeReplacementFences.get(sessionId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (activeReplacementFences.get(sessionId) ?? 1) - 1;
    if (remaining > 0) activeReplacementFences.set(sessionId, remaining);
    else activeReplacementFences.delete(sessionId);
  };
}

export function isBotCanonicalReplacementInProgress(sessionId: string): boolean {
  return (activeReplacementFences.get(sessionId) ?? 0) > 0;
}

export function assertBotCanonicalReplacementNotInProgress(sessionId: string): void {
  if (isBotCanonicalReplacementInProgress(sessionId)) {
    throwIpcError(
      'PRECONDITION_FAILED',
      '伙伴主任务正在切换，请稍后重试',
    );
  }
}
