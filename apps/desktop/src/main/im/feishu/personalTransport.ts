import { createFeishuIM, type FeishuIMOptions, type IMHost } from '@cindy/im';

export function createPersonalFeishuTransport(
  host: IMHost,
  options: Pick<FeishuIMOptions, 'guests' | 'shouldAnnounceLifecycle'>,
) {
  return createFeishuIM(host, { ...options, ipc: false, redactRestErrors: true });
}
