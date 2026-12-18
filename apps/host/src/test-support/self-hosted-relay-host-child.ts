import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import Database from 'better-sqlite3';
import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
import { startRelayServer } from '../../../../packages/device-link-relay/src/index.ts';
import {
  createRelayHostRunner,
  type RelayHostAdopt,
  type RelayHostHandOverProof,
  type RelayHostServer,
} from '../../../desktop/src/main/device-link/selfHostedRelayHostRunnerCore.js';
import { relayHostDataDir, relayHostLockFile } from '../device-link/selfHostedRelayHostCore.js';

const [profileDir, owner, mode = 'normal'] = process.argv.slice(2);
if (!profileDir || !owner) throw new Error('usage: self-hosted-relay-host-child <profile> <owner> [mode]');
const send = (event: Record<string, unknown>) => process.stdout.write(JSON.stringify(event) + '\n');

const lockFile = relayHostLockFile(profileDir, owner);
const runner = createRelayHostRunner<RelayHostServer>({
  lock() {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
    return createSqliteExclusiveFileLock(lockFile, name => new Database(name, { timeout: 0 }));
  },
});

async function launch(adopt: RelayHostAdopt): Promise<RelayHostServer> {
  const server = await startRelayServer({ dataDir: relayHostDataDir(profileDir, owner), host: '127.0.0.1', port: 0 });
  if (mode === 'hang-close') return adopt({ port: server.port, close: () => new Promise<void>(() => {}) });
  if (mode === 'close-fails' || mode === 'late-close-fails') {
    return adopt({ port: server.port, close: async () => { throw new Error('close was not confirmed'); } });
  }
  return adopt(server);
}

async function start() {
  const result = await runner.start('desktop', (_check, _signal, adopt) => launch(adopt));
  send(result.status === 'running' ? { event: 'running', port: result.server.port } : { event: 'start', status: result.status });
}

if (mode === 'late-close-fails') {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let port = 0;
  const starting = runner.start('desktop', async (_check, _signal, adopt) => {
    entered.resolve();
    await gate.promise;
    const server = await launch(adopt);
    port = server.port;
    return server;
  });
  await entered.promise;
  const stopping = runner.stop();
  gate.resolve();
  const [started, stopped] = await Promise.all([starting, stopping]);
  send({ event: 'late', port, start: started.status, stop: stopped, state: runner.state().status, holdsLock: runner.holdsLock(),
    drained: await runner.drained() });
} else {
  await start();
}

readline.createInterface({ input: process.stdin }).on('line', line => {
  if (line === 'stop') {
    send({ event: 'stopping' });
    void runner.stop().then(stopped => send({ event: 'stopped', result: stopped, holdsLock: runner.holdsLock() }));
  }
  if (line === 'handover') {
    void runner.handOver().then(result => {
      const proof: RelayHostHandOverProof = result === 'released'
        ? { status: 'released', lockFile, releasedAt: Date.now() }
        : { status: 'unconfirmed' };
      send({ event: 'handed-over', proof, holdsLock: runner.holdsLock() });
    });
  }
  if (line === 'start') void start();
  if (line === 'resume') {
    runner.resume();
    void start();
  }
  if (line === 'exit') process.exit(0);
});
