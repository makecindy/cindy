/**
 * 自定义提示词（userPrompt）保存通知。
 *
 * renderer 的 lib/userPromptStore 是唯一写入点（本地设置页与云端实例回写都汇到
 * setUserPrompt）；main 读不到 localStorage，因此值变化时由 renderer 发一条通知，
 * main 侧退役本机存量普通运行时（maker-host/user-prompt-runtime-invalidation.ts）。
 * 通知丢失只影响生效及时性：下一次发送请求本来就携带最新值（sessionRequest.userPrompt）。
 */
export const USER_PROMPT_MUTATED = 'user-prompt:mutated';

/** preload 暴露给 renderer 的最小桥；UI 不等待该往返。 */
export interface UserPromptRuntimeBridge {
  mutated(): Promise<{ requested: number; deferred: number; failed: number }>;
}
