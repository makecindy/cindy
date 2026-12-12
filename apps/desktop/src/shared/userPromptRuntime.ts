export const USER_PROMPT_MUTATED = 'user-prompt:mutated';

export interface UserPromptRuntimeBridge {
  mutated(): Promise<{ requested: number; deferred: number; failed: number }>;
}
