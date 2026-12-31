import { deriveLinuxOsCryptKey, decryptOsCryptPayload, encryptOsCryptPayload } from './oscrypt.mjs';
import { readLinuxKeyringSecret } from './linux-keyring.mjs';
import { LinuxCredentialError, openLinuxDesktopCodec, usesKWallet, type LinuxDesktop } from './linux-desktop-codec.ts';
import { hasLinuxDesktopSession } from '../../../desktop/src/main/linuxCredentialHelperCore.ts';
import { LINUX_PASSWORD_STORE_ENV, linuxDesktopIdentity } from '../../../desktop/src/main/linuxPasswordStore.ts';

type Codec = {
  readonly keepsUnreadable?: boolean;
  encrypt(value: string): string;
  decrypt(value: string): string;
  decryptSnapshot?(value: string): Promise<string>;
};

export interface LinuxCodecOptions {
  readonly keyringApplication?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly desktop?: LinuxDesktop | null;
  readonly helperLimitMs?: number;
  readonly helperMaxAnswer?: number;
  readonly readKey?: typeof readLinuxKeyringSecret;
}

const opened = new Map<string, Codec>();
let hostDesktop: LinuxDesktop | null = null;

export function configureLinuxDesktop(desktop: LinuxDesktop | null): void {
  hostDesktop = desktop;
}

export function linuxKeyCodec(key: Buffer): Codec {
  return { encrypt: value => encryptOsCryptPayload(value, key), decrypt: value => decryptOsCryptPayload(value, key) };
}

async function throughDesktop(desktop: LinuxDesktop, env: NodeJS.ProcessEnv, options: LinuxCodecOptions): Promise<Codec> {
  const place = JSON.stringify([desktop.binary, linuxDesktopIdentity(env), env[LINUX_PASSWORD_STORE_ENV]]);
  const known = opened.get(place);
  if (known) return known;
  const codec = await openLinuxDesktopCodec({ desktop, env, limitMs: options.helperLimitMs, maxAnswer: options.helperMaxAnswer });
  opened.set(place, codec);
  return codec;
}

export async function openLinuxCodec(options: LinuxCodecOptions = {}): Promise<Codec> {
  const env = options.env ?? process.env;
  const desktop = options.keyringApplication ? null : options.desktop === undefined ? hostDesktop : options.desktop;
  if (desktop && usesKWallet(env)) return throughDesktop(desktop, env, options);
  try {
    return linuxKeyCodec(deriveLinuxOsCryptKey(await (options.readKey ?? readLinuxKeyringSecret)(options.keyringApplication)));
  } catch (error) {
    const missingTool = (error as { missingTool?: boolean }).missingTool === true;
    if (missingTool && desktop) return throughDesktop(desktop, env, options);
    throw new LinuxCredentialError(!hasLinuxDesktopSession(env) ? 'no-session' : usesKWallet(env) ? 'needs-desktop'
      : missingTool ? 'needs-secret-tool' : 'keyring');
  }
}
