import path from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  files: new Map<string, string>(),
  failCommit: false,
  issued: { certPem: 'cert-key-one', keyPem: 'key-one', notBefore: 0, notAfter: 100_000 },
  issueError: null as Error | null,
  NetworkError: class extends Error {},
}));

vi.mock('node:fs/promises', () => ({
  mkdir: vi.fn(async () => {}),
  readFile: vi.fn(async (file: string) => {
    if (!h.files.has(file)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return h.files.get(file)!;
  }),
  writeFile: vi.fn(async (file: string, value: string) => { h.files.set(file, value); }),
  rename: vi.fn(async (source: string, target: string) => {
    if (h.failCommit && target.endsWith('material.json')) throw new Error('commit interrupted');
    h.files.set(target, h.files.get(source)!);
    h.files.delete(source);
  }),
  rm: vi.fn(async (file: string) => { h.files.delete(file); }),
}));
vi.mock('node:crypto', async importOriginal => ({
  ...await importOriginal<typeof import('node:crypto')>(),
  createPrivateKey: (value: string) => value,
  X509Certificate: class {
    constructor(private readonly cert: string) {}
    checkPrivateKey(key: string) { return this.cert === `cert-${key}`; }
  },
}));
vi.mock('../acme', () => ({
  AcmeClient: class {
    accountUrl = null;
    async obtainCertificate() {
      if (h.issueError) throw h.issueError;
      return h.issued;
    }
  },
  AcmeNetworkError: h.NetworkError,
  createAccountKey: () => ({ export: () => 'test-account-key' }),
  certificateValidity: () => ({ notBefore: 0, notAfter: 100_000 }),
  LETS_ENCRYPT_DIRECTORY: 'https://ca.invalid/directory',
}));

import { CertificateManager } from '../certificates';

const dataDir = path.resolve('in-memory-relay');
const identifier = { type: 'dns' as const, value: 'relay.invalid' };
const manager = () => new CertificateManager({
  dataDir, identifier, now: () => 10_000,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
});

beforeEach(() => {
  h.files.clear();
  h.failCommit = false;
  h.issued = { certPem: 'cert-key-one', keyPem: 'key-one', notBefore: 0, notAfter: 100_000 };
  h.issueError = null;
});

it('marks only certificate-authority network failures as transient in the status file', async () => {
  const status = () => JSON.parse(h.files.get(path.join(dataDir, 'status.json'))!).certificate;
  h.issueError = new h.NetworkError('could not reach the certificate authority (ECONNRESET)');
  await expect(manager().obtain()).rejects.toThrow('ECONNRESET');
  expect(status()).toMatchObject({ state: 'failed', transient: true });
  h.issueError = new Error('validation failed: connection refused');
  await expect(manager().obtain()).rejects.toThrow('validation failed');
  expect(status()).toMatchObject({ state: 'failed' });
  expect(status().transient).toBeUndefined();
});

it('preserves the previous complete TLS identity when committing a renewal fails', async () => {
  await manager().obtain();
  h.issued = { ...h.issued, certPem: 'cert-key-two', keyPem: 'key-two' };
  h.failCommit = true;
  await expect(manager().obtain()).rejects.toThrow('commit interrupted');
  expect(await manager().load()).toMatchObject({ cert: 'cert-key-one', key: 'key-one' });
});

it('reads a valid legacy PEM pair and rejects a mismatched one', async () => {
  h.files.set(path.join(dataDir, 'tls', 'cert.pem'), 'cert-key-one');
  h.files.set(path.join(dataDir, 'tls', 'key.pem'), 'key-one');
  h.files.set(path.join(dataDir, 'tls', 'meta.json'), JSON.stringify({ identifier }));
  expect(await manager().load()).toMatchObject({ cert: 'cert-key-one', key: 'key-one' });
  h.files.set(path.join(dataDir, 'tls', 'key.pem'), 'key-two');
  expect(await manager().load()).toBeNull();
});

it('keeps the saved identity if a new certificate does not match its key', async () => {
  await manager().obtain();
  h.issued = { ...h.issued, certPem: 'cert-another-key', keyPem: 'key-two' };
  await expect(manager().obtain()).rejects.toThrow('certificate does not match its private key');
  expect(await manager().load()).toMatchObject({ cert: 'cert-key-one', key: 'key-one' });
});
