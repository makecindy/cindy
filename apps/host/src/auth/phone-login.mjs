import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { legalLinksForRegion } from '../../../desktop/src/shared/legalLinksForRegion.ts';

export const PHONE_CAPTCHA_MESSAGE = 'Phone sign-in requires web verification. Use the Cindy desktop app or a browser sign-in method.';

async function withHiddenInput(input, output, read) {
  if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== 'function') {
    throw new Error('Phone sign-in requires an interactive terminal. Connect with ssh -t and try again.');
  }
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const abort = new AbortController();
  const terminal = createInterface({ input, output: muted, terminal: true, historySize: 0 });
  const { signal } = abort;
  const cancel = () => abort.abort(new Error('Phone sign-in cancelled. No session was saved.'));
  try {
    if (!input.isRaw) throw new Error('Cannot disable terminal echo.');
    terminal.on('SIGINT', cancel);
    terminal.on('SIGTSTP', cancel);
    terminal.once('close', cancel);
    terminal.once('error', cancel);
    const ask = async prompt => {
      signal.throwIfAborted();
      try {
        const answer = terminal.question('', { signal });
        output.write(prompt);
        return (await answer).trim();
      } catch {
        signal.throwIfAborted();
        throw new Error('Cannot read hidden input from this terminal.');
      } finally {
        output.write('\n');
      }
    };
    const credentials = await read(ask, signal);
    signal.throwIfAborted();
    return credentials;
  } finally {
    terminal.off('close', cancel);
    terminal.close();
    muted.end();
  }
}

const SMS_DIAGNOSTICS = new Set([
  'INVALID_RESPONSE', 'NETWORK_ERROR', 'REQUEST_TIMEOUT', 'AUTH_SERVICE_UNAVAILABLE', 'REGION_MISMATCH',
  'CAPTCHA_REQUIRED', 'CAPTCHA_INVALID', 'CAPTCHA_UNAVAILABLE', 'INVALID_CODE', 'RATE_LIMITED',
  'CODE_ATTEMPTS_EXCEEDED', 'SSO_LOGIN_REQUIRED',
]);

function phoneError(error, stage, warn) {
  const code = error?.code;
  const diagnostic = SMS_DIAGNOSTICS.has(code) ? code : 'AUTH_REQUEST_FAILED';
  warn(`cindy-host login: SMS ${stage} failed [${diagnostic}]`);
  switch (diagnostic) {
    case 'CAPTCHA_REQUIRED':
    case 'CAPTCHA_INVALID':
    case 'CAPTCHA_UNAVAILABLE':
      return new Error(PHONE_CAPTCHA_MESSAGE);
    case 'INVALID_CODE':
      return new Error('The SMS code is incorrect or expired. Start sign-in again.');
    case 'RATE_LIMITED':
    case 'CODE_ATTEMPTS_EXCEEDED':
      return new Error('Too many attempts. Wait before trying again.');
    case 'SSO_LOGIN_REQUIRED':
      return new Error('Your organization requires SSO. Sign in with --org=<domain-or-id>.');
    default:
      return new Error('Phone sign-in failed. Check the number and connection, then try again.');
  }
}

export async function signInByPhone(client, region, input, output, warn = console.warn) {
  const links = legalLinksForRegion(region);
  const { phone, code } = await withHiddenInput(input, output, async (ask, signal) => {
    const phone = await ask(
      `By requesting an SMS you agree to the terms (${links.termsOfService}) and privacy policy (${links.privacyPolicy}).\n`
      + 'Phone number (hidden, Enter to request SMS, Ctrl+C to cancel): ');
    signal.throwIfAborted();
    if (!/^\+?[0-9]{7,15}$/.test(phone)) throw new Error('Enter a valid phone number using digits and an optional leading +.');
    const cancelled = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    try { await Promise.race([client.requestCode('phone', phone, { signal }), cancelled]); }
    catch (error) {
      signal.throwIfAborted();
      throw phoneError(error, 'request', warn);
    }
    const code = await ask('SMS code (hidden): ');
    signal.throwIfAborted();
    if (!/^[0-9]{6}$/.test(code)) throw new Error('Enter a six-digit SMS code.');
    return { phone, code };
  });
  try { return await client.verifyCode('phone', phone, code); }
  catch (error) { throw phoneError(error, 'verification', warn); }
}
