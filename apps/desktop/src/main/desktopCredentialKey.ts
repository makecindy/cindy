import { pbkdf2Sync } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { recoveryFailure } from './handoverFailureCore.js';
import type { StartupDiagnostic } from './profileStartupDiagnostics.js';

type NativeCall = (...args: unknown[]) => unknown;
interface NativeLibraries {
  load(name: string): { func(signature: string): NativeCall };
  decode(pointer: unknown, type: string, length: number): Uint8Array;
}
export type KeychainPassword = (service: string, account: string) => Buffer | number;

const ITEM_NOT_FOUND = -25300;
const REFUSED = new Set([-128, -25293, -25308]);

export function openKeychain(library = '/System/Library/Frameworks/Security.framework/Security'): KeychainPassword {
  const filename = typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url);
  const ffi: NativeLibraries = createRequire(filename)('koffi');
  const security = ffi.load(library);
  const find = security.func('int32_t SecKeychainFindGenericPassword(void *, uint32_t, str, uint32_t, str, _Out_ uint32_t *, _Out_ void **, void *)');
  const release = security.func('int32_t SecKeychainItemFreeContent(void *, void *)');
  return (service, account) => {
    const length = [0];
    const data: unknown[] = [null];
    const status = find(null, Buffer.byteLength(service), service, Buffer.byteLength(account), account, length, data, null);
    if (status !== 0 || !data[0]) return Number(status);
    try { return Buffer.from(ffi.decode(data[0], 'uint8_t', length[0])); }
    finally { release(null, data[0]); }
  };
}

export interface DesktopCredentialKey {
  read(diagnostic?: StartupDiagnostic): Buffer;
  readOrCreate(diagnostic?: StartupDiagnostic): Promise<Buffer>;
}

export function desktopCredentialKey(appName: string, createItem: () => Promise<unknown>,
  open: () => KeychainPassword = openKeychain): DesktopCredentialKey {
  function find(): Buffer | number {
    try { return open()(appName + ' Safe Storage', appName + ' Key'); }
    catch { return 0; }
  }
  function derive(password: Buffer | number, diagnostic?: StartupDiagnostic) {
    if (typeof password === 'number' || !password.length) {
      diagnostic?.(password === ITEM_NOT_FOUND ? 'desktop-credential-missing'
        : typeof password === 'number' && REFUSED.has(password) ? 'desktop-credential-refused' : 'desktop-credential-unavailable');
      throw recoveryFailure('KEYCHAIN');
    }
    try { return pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1'); }
    finally { password.fill(0); }
  }
  return {
    read: diagnostic => derive(find(), diagnostic),
    async readOrCreate(diagnostic) {
      const password = find();
      if (password !== ITEM_NOT_FOUND) return derive(password, diagnostic);
      await createItem().catch(() => undefined);
      return derive(find(), diagnostic);
    },
  };
}
