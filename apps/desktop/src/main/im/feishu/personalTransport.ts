import { createFeishuIM, type FeishuIMOptions, type IMHost } from '@cindy/im';

export function createPersonalFeishuTransport(
  host: IMHost,
  options: Pick<FeishuIMOptions, 'guests' | 'directTopics' | 'shouldAnnounceLifecycle' | 'resultOnlyReplies' | 'reactionsEnabled' | 'requestGuard'>,
) {
  return createFeishuIM(host, { ...options, ipc: false, redactRestErrors: true });
}
