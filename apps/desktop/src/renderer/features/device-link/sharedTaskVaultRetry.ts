export const SHARED_TASK_VAULT_UNREADABLE_RETRY_MS = 5 * 60_000;

export function isSharedTaskVaultUnreadableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return message.includes('AGENT_NET_SHARING_VAULT_UNREADABLE');
}
