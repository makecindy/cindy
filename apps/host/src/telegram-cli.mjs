import { requestHostTelegram } from './control.mjs';
import { parseTelegramConnectUrl } from '../../desktop/src/main/hook-control/telegramDeepLink.js';

const ACTIONS = new Set(['connect', 'list', 'remove', 'online', 'offline']);
const MAX_TOKEN_BYTES = 512;

async function readToken(input) {
  if (input.isTTY) throw new Error('Provide the BotFather token on stdin using hidden input.');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of input) {
    const value = Buffer.from(chunk);
    bytes += value.byteLength;
    if (bytes > MAX_TOKEN_BYTES) throw new Error('Invalid Telegram bot token.');
    chunks.push(value);
  }
  const token = Buffer.concat(chunks).toString('utf8').trim();
  if (!/^\d{1,20}:[A-Za-z0-9_-]{1,256}$/.test(token)) throw new Error('Invalid Telegram bot token.');
  return token;
}

export async function runTelegramCommand(profile, args, input = process.stdin, output = process.stdout) {
  if (args[0] === 'official') {
    const [, action = 'list', bindingId, ...extra] = args;
    if (!['connect', 'list', 'cancel', 'online', 'offline', 'remove'].includes(action) || extra.length ||
        (action === 'remove' ? !bindingId || bindingId.length > 128 : bindingId !== undefined)) {
      throw new Error('Usage: cindy-host telegram official list|connect|cancel|online|offline|remove <binding-id>');
    }
    if (action === 'connect' && !output.isTTY) {
      throw new Error('Use an interactive terminal to display the one-time Telegram authorization link.');
    }
    const result = await requestHostTelegram(profile, `official-${action}`, bindingId ? { bindingId } : {});
    if (action === 'connect') {
      if (!Number.isSafeInteger(result.expiresAt) || result.expiresAt <= Date.now()) {
        throw new Error('Telegram authorization expired.');
      }
      const { url } = parseTelegramConnectUrl(result.link);
      output.write(`${url}\n`);
      return null;
    }
    return result;
  }
  const [action = 'list', ownerUserId, ...extra] = args;
  if (!ACTIONS.has(action) || extra.length || (action === 'connect'
    ? typeof ownerUserId !== 'string' || !/^\d{1,20}$/.test(ownerUserId)
    : ownerUserId !== undefined)) {
    throw new Error('Usage: cindy-host telegram list|remove|online|offline, or cindy-host telegram connect <telegram-user-id> (token on stdin).');
  }
  const body = action === 'connect' ? { ownerUserId, token: await readToken(input) } : {};
  return requestHostTelegram(profile, action, body);
}
