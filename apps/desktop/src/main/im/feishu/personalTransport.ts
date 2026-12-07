import { createFeishuIM, type FeishuIMOptions, type IMHost } from '@cindy/im';

/** Node Host uses the same personal Feishu/Lark transport as Desktop, without IPC registration. */
export function createPersonalFeishuTransport(
  host: IMHost,
  options: Pick<FeishuIMOptions, 'guests' | 'shouldAnnounceLifecycle'>,
) {
  return createFeishuIM(host, { ...options, ipc: false, redactRestErrors: true });
}
