import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import Database from 'better-sqlite3';
import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
import { startRelayServer } from '../../../../packages/device-link-relay/src/index.ts';
import { createRelayHostRunner, type RelayHostServer } from '../../../desktop/src/main/device-link/selfHostedRelayHostRunnerCore.js';
import { relayHostDataDir, relayHostLockFile } from '../device-link/selfHostedRelayHostCore.js';

const [profileDir, owner, mode] = process.argv.slice(2);
if (!profileDir || !owner) throw new Error('usage: self-hosted-relay-host-child <profile> <owner> [hang-close]');
const send = (event: Record<string, unknown>) => process.stdout.write(JSON.stringify(event) + '\n');

const lockFile = relayHostLockFile(profileDir, owner);
const runner = createRelayHostRunner<RelayHostServer>({
  lock() {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
    return createSqliteExclusiveFileLock(lockFile, name => new Database(name, { timeout: 0 }));
  },
});

const result = await runner.start('desktop', async () => {
  const server = await startRelayServer({ dataDir: relayHostDataDir(profileDir, owner), host: '127.0.0.1', port: 0 });
  return mode === 'hang-close' ? { port: server.port, close: () => new Promise<void>(() => {}) } : server;
});
send(result.status === 'running' ? { event: 'running', port: result.server.port } : { event: result.status });

readline.createInterface({ input: process.stdin }).on('line', line => {
  if (line === 'stop') {
    send({ event: 'stopping' });
    void runner.stop().then(stopped => send({ event: 'stopped', result: stopped, holdsLock: runner.holdsLock() }));
  }
  if (line === 'exit') process.exit(0);
});
