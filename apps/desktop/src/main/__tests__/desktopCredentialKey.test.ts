import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import { desktopCredentialKey, openKeychain, type KeychainPassword } from '../desktopCredentialKey';
import { recoveryStage } from '../handoverFailureCore';

const DERIVED = 'ad47d040c184e403f3afc7b04054ec52';
const create = vi.fn(async () => {});
const credential = (open: () => KeychainPassword) => desktopCredentialKey('Cindy', create, open);
beforeEach(() => { create.mockReset().mockResolvedValue(undefined); });

it('derives the key Electron uses from the desktop item and erases the password', () => {
  const password = Buffer.from('synthetic-password');
  const read = vi.fn(() => password);
  expect(credential(() => read).read().toString('hex')).toBe(DERIVED);
  expect(read).toHaveBeenCalledExactlyOnceWith('Cindy Safe Storage', 'Cindy Key');
  expect(password.every(byte => byte === 0)).toBe(true);
});

it.each([
  ['missing', -25300, 'desktop-credential-missing'],
  ['cancelled', -128, 'desktop-credential-refused'],
  ['denied', -25293, 'desktop-credential-refused'],
  ['locked with nobody to ask', -25308, 'desktop-credential-refused'],
  ['broken', -50, 'desktop-credential-unavailable'],
  ['empty', Buffer.alloc(0), 'desktop-credential-unavailable'],
] as const)('stops with its own guidance when the item is %s', async (state, result, check) => {
  for (const action of ['read', 'readOrCreate'] as const) {
    const diagnostic = vi.fn();
    const failure = await Promise.resolve().then(() => credential(() => () => result)[action](diagnostic)).catch(error => error);
    expect(recoveryStage(failure)).toBe('KEYCHAIN');
    expect(diagnostic).toHaveBeenCalledExactlyOnceWith(check);
  }
  expect(create).toHaveBeenCalledTimes(state === 'missing' ? 1 : 0);
});

it('lets the desktop restore a missing item once and uses the new one', async () => {
  let password: Buffer | number = -25300;
  create.mockImplementation(async () => { password = Buffer.from('synthetic-password'); });
  const diagnostic = vi.fn();
  expect((await credential(() => () => password).readOrCreate(diagnostic)).toString('hex')).toBe(DERIVED);
  expect(create).toHaveBeenCalledOnce();
  expect(diagnostic).not.toHaveBeenCalled();
});

it('keeps the same guidance when the desktop cannot restore the item', async () => {
  create.mockRejectedValue(new Error('unavailable'));
  const failure = await credential(() => () => -25300).readOrCreate().catch(error => error);
  expect(recoveryStage(failure)).toBe('KEYCHAIN');
});

it('treats an unusable system library the same way', () => {
  const diagnostic = vi.fn();
  expect(() => credential(() => { throw new Error('missing library'); }).read(diagnostic)).toThrow();
  expect(diagnostic).toHaveBeenCalledExactlyOnceWith('desktop-credential-unavailable');
});

it.runIf(process.platform === 'darwin')('calls the native interface correctly against a stand-in library', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stand-in-keychain-'));
  try {
    writeFileSync(join(dir, 'fake.c'), `#include <stdint.h>
#include <stdlib.h>
#include <string.h>
static int held;
int32_t SecKeychainFindGenericPassword(const void *k, uint32_t sl, const char *s, uint32_t al, const char *a, uint32_t *length, void **data, void *item) {
  if (k || item || held) return -50;
  if (sl != 18 || memcmp(s, "Cindy Safe Storage", 18) || al != 9 || memcmp(a, "Cindy Key", 9)) return -25300;
  *length = 18; *data = malloc(18); memcpy(*data, "synthetic-password", 18); held = 1;
  return 0;
}
int32_t SecKeychainItemFreeContent(void *attributes, void *data) { if (attributes) return -50; free(data); held = 0; return 0; }
`);
    const library = join(dir, 'fake.dylib');
    execFileSync('/usr/bin/clang', ['-dynamiclib', '-o', library, join(dir, 'fake.c')]);
    const read = openKeychain(library);
    for (let i = 0; i < 2; i++) expect(read('Cindy Safe Storage', 'Cindy Key')).toEqual(Buffer.from('synthetic-password'));
    expect(read('Other Safe Storage', 'Cindy Key')).toBe(-25300);
    expect(read('Cindy Safe Storage', 'Cindy')).toBe(-25300);
    expect(credential(() => read).read().toString('hex')).toBe(DERIVED);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
