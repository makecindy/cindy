import { createDiscordIM, type DiscordIMOptions, type IMHost } from '@cindy/im';

export function createPersonalDiscordTransport(host: IMHost, options: DiscordIMOptions) {
  return createDiscordIM(host, { ...options, ipc: false });
}
