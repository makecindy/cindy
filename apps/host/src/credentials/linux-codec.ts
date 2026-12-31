import { deriveLinuxOsCryptKey, decryptOsCryptPayload, encryptOsCryptPayload } from './oscrypt.mjs';
import { readLinuxKeyringSecret } from './linux-keyring.mjs';
import { LinuxCredentialError, openLinuxDesktopCodec, usesKWallet } from './linux-desktop-codec.ts';
import { hasLinuxDesktopSession } from '../../../desktop/src/main/linuxCredentialHelperCore.ts';
import { LINUX_PASSWORD_STORE_ENV, linuxDesktopIdentity } from '../../../desktop/src/main/linuxPasswordStore.ts';
import { bundledLinuxDesktop } from '../runtime-layout.mjs';

type Codec = {
  readonly keepsUnreadable?: boolean;
  encrypt(value: string): string;
  decrypt(value: string): string;
  decryptSnapshot?(value: string): Promise<string>;
};

export interface LinuxCodecOptions {
  readonly keyringApplication?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly desktopBinary?: string | null;
  readonly helperLimitMs?: number;
  readonly helperMaxAnswer?: number;
  readonly readKey?: typeof readLinuxKeyringSecret;
}

const opened = new Map<string, Codec>();

export function linuxKeyCodec(key: Buffer): Codec {
  return { encrypt: value => encryptOsCryptPayload(value, key), decrypt: value => decryptOsCryptPayload(value, key) };
}

async function throughDesktop(binary: string, env: NodeJS.ProcessEnv, options: LinuxCodecOptions): Promise<Codec> {
  const place = JSON.stringify([binary, linuxDesktopIdentity(env), env[LINUX_PASSWORD_STORE_ENV]]);
  const known = opened.get(place);
  if (known) return known;
  const codec = await openLinuxDesktopCodec({ binary, env, limitMs: options.helperLimitMs, maxAnswer: options.helperMaxAnswer });
  opened.set(place, codec);
  return codec;
}

export async function openLinuxCodec(options: LinuxCodecOptions = {}): Promise<Codec> {
  const env = options.env ?? process.env;
  const desktop = options.keyringApplication ? null
    : options.desktopBinary === undefined ? bundledLinuxDesktop() : options.desktopBinary;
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
