import { createTelegramApiClient, createTelegramIM, type IMHost, type TelegramIMOptions } from '@cindy/im';
import { buildPersonalBotCommandMenu } from '../shared/botCommands.js';

type PersonalTransportOptions = Pick<TelegramIMOptions,
  'resolveImageUrl' | 'expiredCardNotice' | 'behavior' | 'ipc'> & {
  translate(key: string): string;
  fetch?: typeof fetch;
};

/** Both launchers use the same settings-page transport, menu and credential operations. */
export function createPersonalTelegramTransport(
  host: IMHost,
  { translate, fetch: fetcher, ...options }: PersonalTransportOptions,
) {
  return createTelegramIM(host, {
    ...options,
    ...(fetcher ? { apiFactory: token => createTelegramApiClient(token, fetcher) } : {}),
    ownerNoticeText: phase => translate(`settings.telegramBot.ownerNotice.${phase}`),
    commandMenu: buildPersonalBotCommandMenu(translate),
  });
}
