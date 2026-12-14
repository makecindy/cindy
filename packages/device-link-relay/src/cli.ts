import { AcmeNetworkError } from './acme';
import { CertificateManager, startChallengeServer, type TlsMaterial } from './certificates';
import { identifierFor } from './csr';
import { RelayError } from './errors';
import type { RelayLogger } from './logger';
import { readTlsFiles, startRelayServer } from './server';
import { initializeRelay, RelayStore } from './store';
import { checkPairedTurn, pairedTurnConfig } from './turn';
import { networkInterfaces } from 'node:os';
import { writeFileSync } from 'node:fs';
import { readFile, readlink } from 'node:fs/promises';
import { RELAY_VERSION } from './version';
import { manageNginx } from './nginx';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const BOOLEAN_FLAGS = new Set(['trust-proxy', 'ipv6', 'existing-certificate', 'tls-at-ingress']);
const ACME_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000];
const ACME_NETWORK_RETRY_DELAYS_MS = [15_000, 30_000, 60_000, 2 * 60_000, 5 * 60_000];
const RENEWAL_CHECK_MS = 60 * 60 * 1000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function parsePort(value: string | undefined, fallback: number, name: string): number {
  const port = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RelayError('BAD_REQUEST', `invalid --${name}`);
  return port;
}

async function prepareAcme(flags: Map<string, string>, dataDir: string) {
  const identifier = identifierFor(required(flags, 'acme-identifier'));
  const manager = new CertificateManager({
    dataDir,
    identifier,
    directoryUrl: flags.get('acme-directory'),
    logger: stderrLogger,
  });
  let challengeHost = flags.get('acme-http-host');
  if (challengeHost === undefined) {
    const apiHost = flags.get('host') ?? '127.0.0.1';
    const family = isIP(apiHost) || (apiHost ? (await lookup(apiHost)).family : 4);
    challengeHost = family === 6 || isIP(identifier.value) === 6 ? '::' : '0.0.0.0';
  }
  await startChallengeServer({ host: challengeHost, port: parsePort(flags.get('acme-http-port'), 80, 'acme-http-port'), challenges: manager.challenges });
  let material: TlsMaterial | null = await manager.load();
  if (material && manager.needsRenewal(material)) material = null;
  let failures = 0;
  let networkFailures = 0;
  while (!material) {
    emit({ event: 'certificate', status: 'requesting', identifier: identifier.value });
    try {
      material = await manager.obtain();
    } catch (error) {
      const delays = error instanceof AcmeNetworkError ? ACME_NETWORK_RETRY_DELAYS_MS : ACME_RETRY_DELAYS_MS;
      const index = error instanceof AcmeNetworkError ? networkFailures++ : failures++;
      const delay = delays[Math.min(index, delays.length - 1)];
      emit({ event: 'certificate', status: 'failed', retryInMs: delay, message: error instanceof Error ? error.message : 'unknown' });
      const previous = await manager.load();
      if (previous) {
        material = previous;
        break;
      }
      await sleep(delay);
    }
  }
  await manager.writeStatus('ready', { notAfter: new Date(material.notAfter).toISOString() });
  return { manager, material };
}

function parseArgs(argv: string[]): { command: string | undefined; flags: Map<string, string> } {
  const flags = new Map<string, string>();
  let command: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      if (command) throw new RelayError('BAD_REQUEST', `unexpected argument: ${arg}`);
      command = arg;
      continue;
    }
    const name = arg.slice(2);
    if (name === 'version' || BOOLEAN_FLAGS.has(name)) {
      flags.set(name, 'true');
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new RelayError('BAD_REQUEST', `missing value for --${name}`);
    flags.set(name, value);
    i++;
  }
  return { command, flags };
}

function required(flags: Map<string, string>, name: string): string {
  const value = flags.get(name);
  if (!value) throw new RelayError('BAD_REQUEST', `--${name} is required`);
  return value;
}

function parseJsonArg(value: string, name: string): unknown {
  try {
    return JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown;
  } catch {
    throw new RelayError('BAD_REQUEST', `--${name} must be base64url-encoded JSON`);
  }
}

function emit(event: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

const stderrLogger: RelayLogger = {
  info: (message, fields) => process.stderr.write(`${JSON.stringify({ level: 'info', message, ...fields })}\n`),
  warn: (message, fields) => process.stderr.write(`${JSON.stringify({ level: 'warn', message, ...fields })}\n`),
  error: (message, fields) => process.stderr.write(`${JSON.stringify({ level: 'error', message, ...fields })}\n`),
};

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (flags.has('version')) {
    emit({ event: 'version', relayVersion: RELAY_VERSION });
    return;
  }
  if (command === 'nginx') {
    const action = required(flags, 'action');
    const address = flags.get('address');
    const resolvedAddresses = action === 'prepare' && address
      ? isIP(address) ? [address] : (await lookup(identifierFor(address).value, { all: true })).map((entry) => entry.address)
      : undefined;
    const result = manageNginx(action, {
      address,
      resolvedAddresses,
      ipv6: flags.has('ipv6'),
      existingCertificate: flags.has('existing-certificate'),
    });
    emit({ event: 'nginx', ...result });
    return;
  }
  if (command === 'init') {
    const { relayId } = await initializeRelay({
      dataDir: required(flags, 'data'),
      name: required(flags, 'name'),
      ownerUserId: required(flags, 'owner-user'),
      ownerDeviceId: required(flags, 'owner-device'),
      ownerDeviceName: required(flags, 'owner-device-name'),
      ownerCredentialHash: required(flags, 'owner-credential-hash'),
      relayId: required(flags, 'relay-id'),
      ownerPublicKey: required(flags, 'owner-public-key'),
      ownerCert: parseJsonArg(required(flags, 'owner-cert'), 'owner-cert'),
    });
    emit({ event: 'initialized', relayId });
    return;
  }
  if (command === 'serve') {
    const certPath = flags.get('tls-cert');
    const keyPath = flags.get('tls-key');
    if (Boolean(certPath) !== Boolean(keyPath)) {
      throw new RelayError('BAD_REQUEST', '--tls-cert and --tls-key must be given together');
    }
    if (flags.has('acme-identifier') && certPath) {
      throw new RelayError('BAD_REQUEST', '--acme-identifier cannot be combined with --tls-cert');
    }
    const port = parsePort(flags.get('port'), 47820, 'port');
    const dataDir = required(flags, 'data');
    const host = flags.get('host') ?? '127.0.0.1';
    const turn = flags.get('paired-turn');
    let turnUrl: string | undefined;
    if (turn) {
      if (!['direct', 'ingress'].includes(turn)) throw new RelayError('BAD_REQUEST', 'invalid paired TURN mode');
      const published = new URL(required(flags, 'public-url'));
      if (published.protocol !== 'https:' || published.username || published.password) throw new RelayError('BAD_REQUEST', 'invalid public TURN address');
      turnUrl = `turns:${published.hostname}:${published.port || 443}?transport=tcp`;
    }
    const acme = flags.has('acme-identifier') ? await prepareAcme(flags, dataDir) : null;
    let material = acme?.material ?? null;
    const handle = await startRelayServer({
      dataDir,
      host,
      port,
      tls: material && !flags.has('tls-at-ingress') ? { cert: material.cert, key: material.key } : certPath && keyPath ? await readTlsFiles(certPath, keyPath) : undefined,
      publicUrl: flags.get('public-url'),
      turnUrl,
      turnReady: turn ? async id => {
        try { return (await readFile('/opt/cindy-relay/paired-turn.ready', 'utf8')).trim() === id; }
        catch { return false; }
      } : undefined,
      turnSocket: turn === 'direct' ? '/run/cindy-relay-turn.sock' : undefined,
      trustProxyHeaders: flags.has('trust-proxy'),
      logger: stderrLogger,
      certificateExpiresAt: () => (material ? new Date(material.notAfter).toISOString() : null),
    });
    emit({ event: 'listening', relayId: handle.relayId, url: handle.localUrl, port: handle.port });
    if (acme) {
      let renewing = false;
      const timer = setInterval(() => {
        if (renewing || !material || !acme.manager.needsRenewal(material)) return;
        renewing = true;
        void acme.manager
          .obtain()
          .then((next) => {
            material = next;
            if (!flags.has('tls-at-ingress')) handle.updateTls({ cert: next.cert, key: next.key });
          })
          .catch(() => {
          })
          .finally(() => {
            renewing = false;
          });
      }, RENEWAL_CHECK_MS);
      timer.unref?.();
    }
    const shutdown = () => {
      void handle.close().then(() => process.exit(0));
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    return;
  }
  if (command === 'turn-check-network') {
    const host = (await readFile('/run/cindy-relay-turn-ingress/host.netns', 'utf8')).trim();
    const current = await readlink('/proc/self/ns/net');
    if (!host || current === host || Object.keys(networkInterfaces()).some(name => name !== 'lo')) {
      throw new Error('TURN_PRIVATE_NETWORK_REQUIRED');
    }
    return;
  }
  if (command === 'turn-config') {
    const store = await RelayStore.open(required(flags, 'data'), () => {});
    writeFileSync(3, pairedTurnConfig(store.mediaSigningKey));
    return;
  }
  if (command === 'turn-check') {
    await checkPairedTurn('/run/cindy-relay-turn.sock');
    return;
  }
  throw new RelayError('BAD_REQUEST', 'usage: relay <init|serve> [options] | relay --version');
}

main().catch((error: unknown) => {
  const relayError = error instanceof RelayError ? error : null;
  emit({
    event: 'error',
    code: relayError?.code ?? 'INTERNAL',
    message: relayError?.message ?? (error instanceof Error ? error.message : 'unknown error'),
  });
  process.exitCode = 1;
});
