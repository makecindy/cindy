import { requestHostTelegram } from './control.mjs';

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

export async function runTelegramCommand(profile, args, input = process.stdin) {
  const [action = 'list', ownerUserId, ...extra] = args;
  if (!ACTIONS.has(action) || extra.length || (action === 'connect'
    ? typeof ownerUserId !== 'string' || !/^\d{1,20}$/.test(ownerUserId)
    : ownerUserId !== undefined)) {
    throw new Error('Usage: cindy-host telegram list|remove|online|offline, or cindy-host telegram connect <telegram-user-id> (token on stdin).');
  }
  const body = action === 'connect' ? { ownerUserId, token: await readToken(input) } : {};
  return requestHostTelegram(profile, action, body);
}
