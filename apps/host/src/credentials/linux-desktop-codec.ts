import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  LINUX_CREDENTIAL_HELPER_ARGUMENT, LINUX_CREDENTIAL_HELPER_DIRECTORY, MAX_LINUX_CREDENTIAL_REQUEST,
  hasLinuxDesktopSession, isLinuxCredentialWallet, type LinuxCredentialAnswer, type LinuxCredentialRequest, type LinuxCredentialWallet,
} from '../../../desktop/src/main/linuxCredentialHelperCore.ts';
import {
  LINUX_PASSWORD_STORE_ENV, linuxDesktopIdentity, linuxPasswordStoreRelaunchArgs,
} from '../../../desktop/src/main/linuxPasswordStore.ts';

const HELPER_LIMIT_MS = 30_000;
const PRIVATE_NAMES = /^(?:CINDY_|XDT_|ELECTRON_|NODE_)/;

export const LINUX_CREDENTIAL_MESSAGES = {
  'no-session': 'Cindy Host cannot read saved sign-ins until you log in to the Linux desktop. Log in, then open Cindy.',
  'no-wallet': 'This Linux desktop has no keyring that Cindy can use. Set up KWallet or GNOME Keyring, then open Cindy.',
  kwallet: 'KWallet is locked, turned off or not running. Turn it on and unlock it, then open Cindy.',
  keyring: 'Unlock the system keyring before connecting Cindy Host.',
  'needs-desktop': 'KDE keeps saved sign-ins in KWallet. Cindy Host reads it through the Cindy desktop app, which is not part of this installation.',
  'needs-secret-tool': 'Cindy Host needs secret-tool to read the system keyring. Install it (libsecret-tools or libsecret), then start Cindy Host again.',
} as const;

export class LinuxCredentialError extends Error {
  readonly code: 'CREDENTIAL_STORE_UNAVAILABLE' | 'CREDENTIAL_STORE_UNDECRYPTABLE';
  readonly transient: boolean;

  constructor(reason: keyof typeof LINUX_CREDENTIAL_MESSAGES | 'undecryptable') {
    super(reason === 'undecryptable' ? 'CREDENTIAL_STORE_UNDECRYPTABLE' : LINUX_CREDENTIAL_MESSAGES[reason]);
    this.name = 'LinuxCredentialError';
    this.code = reason === 'undecryptable' ? 'CREDENTIAL_STORE_UNDECRYPTABLE' : 'CREDENTIAL_STORE_UNAVAILABLE';
    this.transient = reason !== 'undecryptable';
  }
}

export function usesKWallet(env: NodeJS.ProcessEnv): boolean {
  const chosen = env[LINUX_PASSWORD_STORE_ENV];
  if (chosen) return chosen.startsWith('kwallet');
  return linuxDesktopIdentity(env).split(':').some(name => name.trim().toUpperCase() === 'KDE');
}

export interface LinuxDesktopCodecOptions {
  readonly binary: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly limitMs?: number;
  readonly maxAnswer?: number;
}

export async function openLinuxDesktopCodec(options: LinuxDesktopCodecOptions) {
  const env = options.env ?? process.env;
  const limitMs = options.limitMs ?? HELPER_LIMIT_MS;
  const maxAnswer = options.maxAnswer ?? MAX_LINUX_CREDENTIAL_REQUEST;
  const helperEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !PRIVATE_NAMES.test(name)));
  const locked = usesKWallet(env) ? 'kwallet' : 'keyring';
  if (!hasLinuxDesktopSession(env)) throw new LinuxCredentialError('no-session');

  function inOwnDirectory<T>(use: (args: string[]) => T): { result: T; clean: () => void } {
    const directory = mkdtempSync(path.join(tmpdir(), LINUX_CREDENTIAL_HELPER_DIRECTORY));
    const clean = () => { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); };
    try {
      return { clean, result: use([LINUX_CREDENTIAL_HELPER_ARGUMENT, '--ozone-platform=headless', '--user-data-dir=' + directory,
        ...linuxPasswordStoreRelaunchArgs(env[LINUX_PASSWORD_STORE_ENV] ?? '')]) };
    } catch (error) {
      clean();
      throw error;
    }
  }

  function parse(text: string, wallet?: LinuxCredentialWallet) {
    let answer: LinuxCredentialAnswer | undefined;
    try { answer = JSON.parse(text) as LinuxCredentialAnswer; } catch {}
    if (answer && 'error' in answer) {
      throw new LinuxCredentialError(answer.error === 'unavailable' ? locked : answer.error);
    }
    if (!answer || !isLinuxCredentialWallet(answer.wallet) || (wallet !== undefined && answer.wallet !== wallet)) {
      throw new LinuxCredentialError(locked);
    }
    return answer;
  }

  async function ask(request: LinuxCredentialRequest, wallet?: LinuxCredentialWallet) {
    const { result: child, clean } = inOwnDirectory(args =>
      spawn(options.binary, args, { env: helperEnv, stdio: ['pipe', 'pipe', 'ignore'] }));
    const limit = setTimeout(() => { child.kill('SIGKILL'); }, limitMs);
    try {
      const output = await new Promise<string>((resolve, reject) => {
        let text = '';
        child.once('error', reject);
        child.stdin.on('error', () => {});
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
          if (child.killed) return;
          text += chunk;
          if (text.length <= maxAnswer) return;
          text = '';
          child.kill('SIGKILL');
        });
        child.once('close', () => { resolve(text); });
        child.stdin.end(JSON.stringify(request));
      }).catch(() => { throw new LinuxCredentialError(locked); });
      return parse(output, wallet);
    } finally {
      clearTimeout(limit);
      clean();
    }
  }

  function askNow(request: LinuxCredentialRequest, wallet: LinuxCredentialWallet) {
    const { result, clean } = inOwnDirectory(args => spawnSync(options.binary, args, {
      input: JSON.stringify(request), encoding: 'utf8', env: helperEnv, stdio: ['pipe', 'pipe', 'ignore'],
      timeout: limitMs, killSignal: 'SIGKILL', maxBuffer: maxAnswer,
    }));
    clean();
    if (result.error) throw new LinuxCredentialError(locked);
    return parse(result.stdout, wallet);
  }

  const value = (answer: { readonly value?: string }) => {
    if (typeof answer.value !== 'string') throw new LinuxCredentialError(locked);
    return answer.value;
  };
  const { wallet } = await ask({ operation: 'open' });
  return {
    keepsUnreadable: true,
    encrypt: (text: string) => value(askNow({ operation: 'encrypt', value: text, wallet }, wallet)),
    decrypt: (text: string) => value(askNow({ operation: 'decrypt', value: text, wallet }, wallet)),
    decryptSnapshot: async (text: string) => value(await ask({ operation: 'decrypt', value: text, wallet }, wallet)),
  };
}
