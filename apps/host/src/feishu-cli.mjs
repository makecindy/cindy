import { requestHostFeishu } from './control.mjs';
import { FEISHU_APP_ID_RE, parseFeishuConnectUrl } from '../../desktop/src/main/hook-control/feishuDeepLink.js';

const MAX_SECRET_BYTES = 512;
const FEISHU_CLI_APP_ID_RE = /^cli_[0-9a-fA-F]{16}$/;
const FEISHU_OWNER_OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{1,128}$/;

async function readSecret(input) {
  if (input.isTTY) throw new Error('Provide the app secret through hidden stdin.');
  const chunks = [];
  let size = 0;
  for await (const chunk of input) {
    const bytes = Buffer.from(chunk);
    size += bytes.byteLength;
    if (size > MAX_SECRET_BYTES) throw new Error('Invalid Feishu app secret.');
    chunks.push(bytes);
  }
  const value = Buffer.concat(chunks).toString('utf8').trim();
  if (!value || value.length > MAX_SECRET_BYTES || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error('Invalid Feishu app secret.');
  }
  return value;
}

export async function runFeishuCommand(profile, args, input = process.stdin, output = process.stdout) {
  if (args[0] === 'official') {
    const [, action = 'list', id, ...extra] = args;
    const bindingAction = action === 'select' || action === 'remove';
    if (!['list', 'connect', 'cancel', 'select', 'remove'].includes(action) || extra.length ||
        (action === 'connect' ? !FEISHU_APP_ID_RE.test(id ?? '')
          : bindingAction ? !id || id.length > 128 : id !== undefined)) {
      throw new Error('Usage: cindy-host feishu official list|connect <app-id>|cancel|select <binding-id>|remove <binding-id>');
    }
    if (action === 'connect' && !output.isTTY) {
      throw new Error('Use an interactive terminal for the one-time Feishu authorization link.');
    }
    const result = await requestHostFeishu(profile, `official-${action}`,
      action === 'connect' ? { appId: id } : bindingAction ? { bindingId: id } : {});
    if (action !== 'connect') return result;
    if (!Number.isSafeInteger(result.expiresAt) || result.expiresAt <= Date.now()) {
      throw new Error('Feishu authorization expired.');
    }
    const link = parseFeishuConnectUrl(result.link);
    if (link.appId !== id) throw new Error('Feishu authorization application changed.');
    output.write(`${link.url}
`);
    return null;
  }
  const [action = 'list', brand, appId, ...extra] = args;
  let ownerOpenId;
  if (action === 'connect' && extra.length > 0) {
    if (extra.length !== 2 || extra[0] !== '--owner-open-id' || !FEISHU_OWNER_OPEN_ID_RE.test(extra[1])) {
      throw new Error('Usage: cindy-host feishu connect <feishu|lark> <app-id> [--owner-open-id <open-id>] (app secret on stdin).');
    }
    ownerOpenId = extra[1];
  }
  if (!['list', 'connect', 'remove', 'reconnect'].includes(action) ||
      (action !== 'connect' && extra.length > 0) ||
      (action === 'connect'
        ? !['feishu', 'lark'].includes(brand) || !FEISHU_CLI_APP_ID_RE.test(appId ?? '')
        : brand !== undefined || appId !== undefined)) {
    throw new Error('Usage: cindy-host feishu list|remove|reconnect, or cindy-host feishu connect <feishu|lark> <app-id> (app secret on stdin).');
  }
  const body = action === 'connect' ? { service: brand, appId, appSecret: await readSecret(input), ...(ownerOpenId ? { ownerOpenId } : {}) } : {};
  return requestHostFeishu(profile, action, body);
}
