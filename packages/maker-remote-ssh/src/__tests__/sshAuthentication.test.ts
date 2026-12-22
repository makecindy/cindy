import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { resolveIdentityFingerprints } from '../sshAuthentication.js';

const RFC4716_RSA_PUBLIC_KEY = [
  '---- BEGIN SSH2 PUBLIC KEY ----',
  'Comment: "cindy-test-rsa"',
  'AAAAB3NzaC1yc2EAAAADAQABAAABAQC+TJUG/IWK5Qi5yGFZVAHdH3s6RwYKgeUuufZQQ9',
  'dFrh+Tu1LwT/dEFOt2l6EAcZBIkwKhUEgsYCvjhPn7JBQYWCufWzz/TCC1i5giVCH+qv7b',
  'SQpBpppEvy8Bo2AOriFXk1Kp9LEX5oJAqHz0faNo7OJ6p5gUNpbTEmpsPSXuPFAWcVeogg',
  '0TaAvlTHSSpuciS2JBUg/7n6Je+aXgRzqNGbHyjwF5TGy5aaVSvztZlWN6BxzkUAJFX3FT',
  'yURKrVkAIAMTCPn33DIW45t+KcDCceyghENz+89vKvjj7ujuiW17i/YfjO6w3Nyu48ilSL',
  'Wg1WIjzjGM3baZ6SvfuXmT',
  '---- END SSH2 PUBLIC KEY ----',
  '',
].join('\n');

const RFC4716_ED25519_PUBLIC_KEY = [
  '---- BEGIN SSH2 PUBLIC KEY ----',
  'Comment: "cindy-test-ed25519"',
  'AAAAC3NzaC1lZDI1NTE5AAAAIA/p/GePpkpxCUwf9GSdNGu90TILRIpl7tJIo43fHMZK',
  '---- END SSH2 PUBLIC KEY ----',
  '',
].join('\n');

const scratchDirs: string[] = [];

async function identityFileWithPublicKey(publicKey: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ssh-authentication-'));
  scratchDirs.push(dir);
  const identityFile = path.join(dir, 'id_test');
  await fs.writeFile(`${identityFile}.pub`, publicKey);
  return identityFile;
}

afterEach(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('resolveIdentityFingerprints public key formats', () => {
  it('resolves an RFC 4716 RSA public key with CRLF line endings', async () => {
    const identityFile = await identityFileWithPublicKey(
      RFC4716_RSA_PUBLIC_KEY.replace(/\n/g, '\r\n'),
    );
    await expect(resolveIdentityFingerprints(identityFile)).resolves.toEqual({
      fingerprints: ['SHA256:NNR0x6nsfKpkmZ4mIIAdqj2GmyFRM3rD7r9mzuJzwLE'],
      missing: false,
      invalid: false,
    });
  });

  it('resolves an RFC 4716 Ed25519 public key', async () => {
    const identityFile = await identityFileWithPublicKey(RFC4716_ED25519_PUBLIC_KEY);
    await expect(resolveIdentityFingerprints(identityFile)).resolves.toEqual({
      fingerprints: ['SHA256:Y1FR4M3sKABWyKBbZH5cLvYS6e5E5i/JZHEnOjg6JPE'],
      missing: false,
      invalid: false,
    });
  });

  it('skips continued RFC 4716 header values', async () => {
    const identityFile = await identityFileWithPublicKey(RFC4716_RSA_PUBLIC_KEY.replace(
      'Comment: "cindy-test-rsa"',
      'Comment: "cindy-test-rsa \\\ncontinued-header-value"',
    ));
    await expect(resolveIdentityFingerprints(identityFile)).resolves.toEqual({
      fingerprints: ['SHA256:NNR0x6nsfKpkmZ4mIIAdqj2GmyFRM3rD7r9mzuJzwLE'],
      missing: false,
      invalid: false,
    });
  });

  it('treats an empty RFC 4716 header value as a header', async () => {
    const identityFile = await identityFileWithPublicKey(
      RFC4716_RSA_PUBLIC_KEY.replace('Comment: "cindy-test-rsa"', 'Comment: '),
    );
    await expect(resolveIdentityFingerprints(identityFile)).resolves.toEqual({
      fingerprints: ['SHA256:NNR0x6nsfKpkmZ4mIIAdqj2GmyFRM3rD7r9mzuJzwLE'],
      missing: false,
      invalid: false,
    });
  });

  it('rejects malformed RFC 4716 text', async () => {
    const identityFile = await identityFileWithPublicKey([
      '---- BEGIN SSH2 PUBLIC KEY ----',
      'not base64',
      '---- END SSH2 PUBLIC KEY ----',
      '',
    ].join('\n'));
    await expect(resolveIdentityFingerprints(identityFile)).resolves.toEqual({
      fingerprints: [],
      missing: false,
      invalid: true,
    });
  });
});
