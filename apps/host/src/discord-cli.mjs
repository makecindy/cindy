import { requestHostDiscord } from './control.mjs';
import { parseDiscordConnectUrl } from '../../desktop/src/main/hook-control/discordDeepLink.js';

const MAX_TOKEN_BYTES = 512;
const USAGE = 'Usage: cindy-host discord list|remove|reconnect, or cindy-host discord connect <discord-user-id> (token on stdin).';
const SINGLE_RECEIVER = 'Enable the same Discord bot on only one computer. If it is connected elsewhere, it can reply twice. To move it here, disable it on the other computer first, then enable it here.';

async function readToken(input) {
  if (input.isTTY) throw new Error('Provide the Discord bot token through hidden stdin.');
  const chunks = [];
  let size = 0;
  for await (const chunk of input) {
    const bytes = Buffer.from(chunk);
    size += bytes.byteLength;
    if (size > MAX_TOKEN_BYTES + 2) throw new Error('Invalid Discord bot token.');
    chunks.push(bytes);
  }
  const token = Buffer.concat(chunks).toString('utf8').trim();
  if (!/^[!-~]{1,512}$/.test(token)) throw new Error('Invalid Discord bot token.');
  return token;
}

export async function runDiscordCommand(profile, args, input = process.stdin, notice = process.stderr, output = process.stdout) {
  if (args[0] === 'official') {
    const [, action = 'list', bindingId, ...extra] = args;
    if (!['list', 'connect', 'cancel', 'remove'].includes(action) || extra.length ||
        (action === 'remove' ? !bindingId || bindingId.length > 128 : bindingId !== undefined)) {
      throw new Error('Usage: cindy-host discord official list|connect|cancel|remove <binding-id>');
    }
    if (action === 'connect' && !output.isTTY) {
      throw new Error('Use an interactive terminal for the one-time Discord association code.');
    }
    const result = await requestHostDiscord(profile, `official-${action}`, action === 'remove' ? { bindingId } : {});
    if (action !== 'connect') return result;
    if (!Number.isSafeInteger(result.expiresAt) || result.expiresAt <= Date.now() ||
        !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(result.bindCode)) {
      throw new Error('Discord authorization is invalid or expired.');
    }
    const { url } = parseDiscordConnectUrl(result.link);
    output.write(`Add the Cindy app: ${url}\nIn Discord, send the bot this code in a DM or run /bind code:${result.bindCode}\n`);
    return null;
  }
  const [action = 'list', userId, ...extra] = args;
  if (!['list', 'connect', 'remove', 'reconnect'].includes(action) || extra.length ||
      (action === 'connect' ? !/^\d{17,20}$/.test(userId ?? '') : userId !== undefined)) {
    throw new Error(USAGE);
  }
  const body = action === 'connect' ? { ownerUserId: userId, token: await readToken(input) } : {};
  const result = await requestHostDiscord(profile, action, body);
  if (action === 'connect' && result?.configured && !result.saveErrorStatus &&
      (result.status?.kind === 'connected' || result.status?.kind === 'connecting')) {
    notice.write(`${SINGLE_RECEIVER}\n`);
  }
  return result;
}
