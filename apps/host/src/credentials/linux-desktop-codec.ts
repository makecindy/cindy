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

export interface LinuxDesktopRequest {
  readonly args: string[];
  readonly env: NodeJS.ProcessEnv;
  readonly input: string;
  readonly limitMs: number;
  readonly maxAnswer: number;
}

export interface LinuxDesktop {
  readonly binary: string;
  ask(request: LinuxDesktopRequest): Promise<string>;
  askNow(request: LinuxDesktopRequest): string;
}

export interface LinuxDesktopCodecOptions {
  readonly desktop: LinuxDesktop;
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

  function inOwnDirectory(input: LinuxCredentialRequest) {
    const directory = mkdtempSync(path.join(tmpdir(), LINUX_CREDENTIAL_HELPER_DIRECTORY));
    const request: LinuxDesktopRequest = {
      args: [LINUX_CREDENTIAL_HELPER_ARGUMENT, '--ozone-platform=headless', '--user-data-dir=' + directory,
        ...linuxPasswordStoreRelaunchArgs(env[LINUX_PASSWORD_STORE_ENV] ?? '')],
      env: helperEnv, input: JSON.stringify(input), limitMs, maxAnswer,
    };
    return { request, clean: () => {
      try { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    } };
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

  async function ask(input: LinuxCredentialRequest, wallet?: LinuxCredentialWallet) {
    const { request, clean } = inOwnDirectory(input);
    try {
      return parse(await options.desktop.ask(request).catch(() => { throw new LinuxCredentialError(locked); }), wallet);
    } finally {
      clean();
    }
  }

  function askNow(input: LinuxCredentialRequest, wallet: LinuxCredentialWallet) {
    const { request, clean } = inOwnDirectory(input);
    let output: string;
    try {
      output = options.desktop.askNow(request);
    } catch {
      throw new LinuxCredentialError(locked);
    } finally {
      clean();
    }
    return parse(output, wallet);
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
