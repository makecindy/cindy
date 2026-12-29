import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import Database from 'better-sqlite3';
import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
import { startRelayServer } from '../../../../packages/device-link-relay/src/index.ts';
import {
  createDesktopRelayHandover,
  RelayHandoverError,
  watchRelayHandoverReturn,
} from '../../../desktop/src/main/device-link/selfHostedRelayHandoverCore.js';
import {
  createRelayHostRunner,
  type RelayHostAdopt,
  type RelayHostServer,
} from '../../../desktop/src/main/device-link/selfHostedRelayHostRunnerCore.js';
import { relayHandoverFile, relayHostDataDir, relayHostLockFile } from '../device-link/selfHostedRelayHostCore.js';

const [profileDir, owner, mode = 'normal'] = process.argv.slice(2);
if (!profileDir || !owner) throw new Error('usage: self-hosted-relay-host-child <profile> <owner> [mode]');
const send = (event: Record<string, unknown>) => process.stdout.write(JSON.stringify(event) + '\n');

const lockFile = relayHostLockFile(profileDir, owner);
const handover = createDesktopRelayHandover({
  file: () => relayHandoverFile(profileDir, owner),
  lockFile: () => lockFile,
  owner: () => owner,
  instance: randomUUID(),
});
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

let stopWatching: (() => void) | null = null;

function lockFree() {
  const lock = createSqliteExclusiveFileLock(lockFile, name => new Database(name, { timeout: 0 }));
  if (!lock.tryAcquire()) return false;
  lock.release();
  return true;
}

function watchReturn(handoverId: string) {
  stopWatching?.();
  stopWatching = watchRelayHandoverReturn(relayHandoverFile(profileDir, owner), handoverId, () => {
    stopWatching = null;
    resume(handoverId);
  }, { lockFree });
}

async function start() {
  const result = await runner.start('desktop', async (_check, _signal, adopt) => {
    const consumeHandover = handover.admitStart();
    const server = await launch(adopt);
    consumeHandover();
    return server;
  });
  if (result.status === 'running') {
    send({ event: 'running', port: result.server.port });
    return;
  }
  const refused = result.status === 'failed' && result.error instanceof RelayHandoverError;
  const waiting = mode === 'auto-resume' && (refused || result.status === 'busy') ? handover.awaitingReturn() : null;
  if (waiting) watchReturn(waiting);
  if (mode === 'auto-resume' && (refused || result.status === 'busy')) {
    send({ event: 'start', status: refused ? 'handed-over' : result.status, waiting });
  } else if (refused) send({ event: 'start', status: 'handed-over' });
  else send({ event: 'start', status: result.status });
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

function resume(handoverId: string) {
  const resumed = handover.resume(handoverId);
  send({ event: 'resumed', result: resumed });
  if (resumed === 'resumed') {
    runner.resume();
    void start();
  }
}

readline.createInterface({ input: process.stdin }).on('line', line => {
  if (line === 'stop') {
    send({ event: 'stopping' });
    void runner.stop().then(stopped => send({ event: 'stopped', result: stopped, holdsLock: runner.holdsLock() }));
  }
  if (line === 'handover') {
    const begun = handover.begin();
    void runner.handOver(begun.steps).then(result => {
      send({ event: 'handed-over', result: result.status, proof: begun.proof(), handoverId: begun.handoverId,
        holdsLock: runner.holdsLock() });
      if (mode === 'auto-resume' && result.status === 'released') watchReturn(begun.handoverId);
    });
  }
  if (line === 'status') send({ event: 'status', ...handover.status() });
  if (line === 'start') void start();
  if (line.startsWith('resume ')) resume(line.slice('resume '.length));
  if (line === 'exit') process.exit(0);
});
