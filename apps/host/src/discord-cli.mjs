import { requestHostDiscord } from './control.mjs';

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

export async function runDiscordCommand(profile, args, input = process.stdin, notice = process.stderr) {
  const [action = 'list', userId, ...extra] = args;
  if (!['list', 'connect', 'remove', 'reconnect'].includes(action) || extra.length ||
      (action === 'connect' ? !/^\d{17,20}$/.test(userId ?? '') : userId !== undefined)) {
    throw new Error(USAGE);
  }
  const body = action === 'connect' ? { ownerUserId: userId, token: await readToken(input) } : {};
  const result = await requestHostDiscord(profile, action, body);
  if (action === 'connect' && result?.status?.kind === 'connected' && !result.saveErrorStatus) {
    notice.write(`${SINGLE_RECEIVER}\n`);
  }
  return result;
}
