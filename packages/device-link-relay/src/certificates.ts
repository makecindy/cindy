import { createPrivateKey, randomUUID, X509Certificate } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import {
  AcmeClient,
  AcmeNetworkError,
  certificateValidity,
  createAccountKey,
  LETS_ENCRYPT_DIRECTORY,
  type IssuedCertificate,
} from './acme';
import type { CertificateIdentifier } from './csr';
import type { RelayLogger } from './logger';

export const STATUS_FILE = 'status.json';
const CHALLENGE_PREFIX = '/.well-known/acme-challenge/';

export interface TlsMaterial {
  cert: string;
  key: string;
  notBefore: number;
  notAfter: number;
}

export type CertificateState = 'requesting' | 'ready' | 'failed';

export interface CertificateManagerOptions {
  dataDir: string;
  identifier: CertificateIdentifier;
  directoryUrl?: string;
  logger: RelayLogger;
  now?: () => number;
  fetchImpl?: typeof fetch;
}

async function writeFileAtomically(file: string, content: string, mode: number): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, content, { mode, flag: 'wx' });
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readOptional(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export class CertificateManager {
  readonly challenges = new Map<string, string>();
  private readonly now: () => number;
  private readonly directoryUrl: string;

  constructor(private readonly options: CertificateManagerOptions) {
    this.now = options.now ?? Date.now;
    this.directoryUrl = options.directoryUrl ?? LETS_ENCRYPT_DIRECTORY;
  }

  private file(...parts: string[]): string {
    return path.join(this.options.dataDir, ...parts);
  }

  async load(): Promise<TlsMaterial | null> {
    const materialText = await readOptional(this.file('tls', 'material.json'));
    try {
      let cert: string;
      let key: string;
      let meta: { identifier?: CertificateIdentifier };
      if (materialText !== null) {
        const stored = JSON.parse(materialText) as TlsMaterial & { identifier?: CertificateIdentifier };
        cert = stored.cert;
        key = stored.key;
        meta = stored;
      } else {
        const [legacyCert, legacyKey, metaText] = await Promise.all([
          readOptional(this.file('tls', 'cert.pem')),
          readOptional(this.file('tls', 'key.pem')),
          readOptional(this.file('tls', 'meta.json')),
        ]);
        if (!legacyCert || !legacyKey || !metaText) return null;
        cert = legacyCert;
        key = legacyKey;
        meta = JSON.parse(metaText) as { identifier?: CertificateIdentifier };
      }
      if (meta.identifier?.type !== this.options.identifier.type || meta.identifier.value !== this.options.identifier.value) {
        return null;
      }
      if (!new X509Certificate(cert).checkPrivateKey(createPrivateKey(key))) return null;
      const validity = certificateValidity(cert);
      if (validity.notAfter <= this.now()) return null;
      return { cert, key, ...validity };
    } catch {
      return null;
    }
  }

  needsRenewal(material: TlsMaterial): boolean {
    const lifetime = material.notAfter - material.notBefore;
    return material.notAfter - this.now() < lifetime / 3;
  }

  async obtain(): Promise<TlsMaterial> {
    await this.writeStatus('requesting');
    try {
      const issued = await this.issue();
      if (!new X509Certificate(issued.certPem).checkPrivateKey(createPrivateKey(issued.keyPem))) {
        throw new Error('certificate does not match its private key');
      }
      await writeFileAtomically(
        this.file('tls', 'material.json'),
        JSON.stringify({ cert: issued.certPem, key: issued.keyPem, identifier: this.options.identifier }),
        0o600,
      );
      await this.writeStatus('ready', { notAfter: new Date(issued.notAfter).toISOString() });
      this.options.logger.info('certificate issued', { notAfter: new Date(issued.notAfter).toISOString() });
      return { cert: issued.certPem, key: issued.keyPem, notBefore: issued.notBefore, notAfter: issued.notAfter };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown error';
      const transient = error instanceof AcmeNetworkError;
      await this.writeStatus('failed', { error: message.slice(0, 500), ...(transient ? { transient } : {}) });
      this.options.logger.error('certificate request failed', { reason: message.slice(0, 500), transient });
      throw error;
    }
  }

  private async issue(): Promise<IssuedCertificate> {
    const keyFile = this.file('acme', 'account-key.pem');
    const accountFile = this.file('acme', 'account.json');
    let keyPem = await readOptional(keyFile);
    if (!keyPem) {
      keyPem = createAccountKey().export({ type: 'pkcs8', format: 'pem' }) as string;
      await writeFileAtomically(keyFile, keyPem, 0o600);
    }
    let accountUrl: string | null = null;
    try {
      const saved = JSON.parse((await readOptional(accountFile)) ?? '{}') as { directoryUrl?: string; accountUrl?: string };
      if (saved.directoryUrl === this.directoryUrl && typeof saved.accountUrl === 'string') accountUrl = saved.accountUrl;
    } catch {
      accountUrl = null;
    }
    const client = new AcmeClient({
      directoryUrl: this.directoryUrl,
      accountKey: createPrivateKey(keyPem),
      accountUrl,
      fetchImpl: this.options.fetchImpl,
      log: (message) => this.options.logger.info(message),
    });
    try {
      return await client.obtainCertificate(this.options.identifier, this.challenges);
    } finally {
      if (client.accountUrl && client.accountUrl !== accountUrl) {
        await writeFileAtomically(accountFile, JSON.stringify({ directoryUrl: this.directoryUrl, accountUrl: client.accountUrl }), 0o600);
      }
    }
  }

  async writeStatus(state: CertificateState, extra: { notAfter?: string; error?: string; transient?: boolean } = {}): Promise<void> {
    const status = {
      certificate: { state, identifier: this.options.identifier.value, ...extra, updatedAt: new Date(this.now()).toISOString() },
    };
    await writeFileAtomically(this.file(STATUS_FILE), JSON.stringify(status), 0o600).catch(() => undefined);
  }
}

export async function startChallengeServer(options: {
  host: string;
  port: number;
  challenges: Map<string, string>;
}): Promise<{ port: number; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://relay.invalid').pathname;
    } catch {
      res.writeHead(400, { 'Connection': 'close', 'Content-Type': 'text/plain' });
      res.end('Invalid request target.\n');
      return;
    }
    if (req.method === 'GET' && pathname.startsWith(CHALLENGE_PREFIX)) {
      const answer = options.challenges.get(pathname.slice(CHALLENGE_PREFIX.length));
      if (answer) {
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': String(Buffer.byteLength(answer)) });
        res.end(answer);
        return;
      }
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('This is a Cindy relay. Use https.\n');
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 10_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
