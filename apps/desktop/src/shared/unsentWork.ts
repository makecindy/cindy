export const UNSENT_WORK_REQUEST_CHANNEL = 'window-unsent-work:request';
export const UNSENT_WORK_ANSWER_CHANNEL = 'window-unsent-work:answer';
export const UNSENT_WORK_READY_CHANNEL = 'window-unsent-work:ready';
export const UNSENT_WORK_SAVE_TIMEOUT_MS = 3_000;
export const UNSENT_WORK_WINDOW_TIMEOUT_MS = 5_000;
export const UNSENT_WORK_KINDS = ['draft', 'message-edit', 'question', 'attachment', 'file-edit', 'dictation'] as const;
export type UnsentWorkKind = (typeof UNSENT_WORK_KINDS)[number];
export const WINDOW_NOT_RESPONDING = 'window-not-responding' as const;
export type UnsentWork = UnsentWorkKind | typeof WINDOW_NOT_RESPONDING;
export interface UnsentWorkApi {
  onRequest(listener: (requestId: string) => void): () => void;
  answer(requestId: string, kinds: readonly UnsentWorkKind[]): Promise<boolean>;
  notifyReady(ready: boolean): void;
}
export function parseUnsentWorkKinds(value: unknown): UnsentWorkKind[] | null {
  if (!Array.isArray(value)) return null;
  const kinds = UNSENT_WORK_KINDS.filter((kind) => value.includes(kind));
  return value.every((item) => kinds.includes(item)) ? kinds : null;
}
