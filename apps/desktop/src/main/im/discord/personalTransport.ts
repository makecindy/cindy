import { createDiscordIM, type DiscordIMOptions, type IMHost } from '@cindy/im';

/** The native Host command and Desktop settings use the same Discord connection. */
export function createPersonalDiscordTransport(host: IMHost, options: DiscordIMOptions) {
  return createDiscordIM(host, { ...options, ipc: false });
}
