import { mock } from 'node:test';
import fs from 'node:fs/promises';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import * as store from '../../../desktop/src/main/device-link/remoteMediaMemoryCore.js';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { WebSocket } from 'ws';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { createHostPlatformRpc } from '@cindy/maker-shared/host-platform-rpc';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createIntegrationCache } from '../../../desktop/src/main/cindy-media/integrationCacheCore.js';
import { createPersistentImageCache } from '../../../desktop/src/main/device-link/persistentImageCacheCore.js';
import { createMediaWindows, drainReceiptBytes, type DrainRequest } from '../../../desktop/src/main/device-link/mediaWindowDrainCore.js';
import { remoteMediaTraffic } from '../../../desktop/src/main/device-link/remoteMediaDrainCore.js';
import { hostBlobStore, hostMediaIngest } from '../media-store.js';

const [profile, file] = process.argv.slice(2);
configureUserDataDir(profile);
commitVolatileAppSession('cloud', 'A', true);
const db = new Database(file, { fileMustExist: true });
setCurrentDbClient(createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) }), 'A');
const delayed = Promise.withResolvers<void>();
const resumed = Promise.withResolvers<void>();
const cancelled = Promise.withResolvers<void>();
const keys = generateKeyPairSync('ed25519');
const windows = createMediaWindows(keys.privateKey);
const frames: object[] = [];
const owner = { dataOwnerId: 'A', ownerGeneration: 1 };
const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l6cAAAAASUVORK5CYII=', 'base64');
const integration = createIntegrationCache({ blobStore: hostBlobStore, ingestMedia: hostMediaIngest.ingestMedia });
const entered = Promise.withResolvers<void>();
const finish = Promise.withResolvers<void>();
const written = Promise.withResolvers<string>();
const cache = createPersistentImageCache({
  ...integration,
  async integrationCachePut(...args) {
    const result = await integration.integrationCachePut(...args);
    written.resolve(result.hash);
    await finish.promise;
    return result;
  },
}, () => remoteMediaTraffic.capture());
const access = () => cache(['desktop'])!;
let writer: Promise<string>;
let socket: WebSocket;
let mode = '';
let prior = '';
const count = () => store.remoteMediaMemoryCounters().remoteMediaLocalEntries;
type Command = {
  command: string; mode: string; endpoint: string; instanceId: string; token: string;
  window: DrainRequest; message: unknown[];
};
async function handle(input: Command) {
  switch (input.command) {
    case 'key': return keys.publicKey.export({ format: 'pem', type: 'spki' });
    case 'connect': {
      const { instanceId, token, endpoint } = input;
      socket = new WebSocket(endpoint, { headers: { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId } });
      const media = windows.connect({
        instanceId, owner: () => mode === 'epoch' ? { ...owner, ownerGeneration: 2 } : owner,
        frames: () => mode === 'missing' ? [...frames, {}] : frames,
        check() { assert.equal(socket.readyState, WebSocket.OPEN); },
        clear() {
          const verify = store.clearLocalEntries();
          if (mode === 'opened') windows.invalidate();
          return verify;
        },
      });
      socket.once('close', media.close);
      createHostPlatformRpc(socket, {
        assertCurrent() {},
        async execute(value, signal) {
          const method = (value as { method: string }).method;
          if (method === 'freeze' || method === 'resume') return true;
          const request = value as DrainRequest;
          if (request.method !== 'media.drain') return { protocol: 1, pid: process.pid, id: 'peer', mediaChannel: media.channel };
          if (mode === 'replay') return prior;
          if (request.phase === 'release' && mode === 'missing-release') return null;
          const result = media.drain(request, signal);
          entered.resolve();
          prior = await result;
          if (request.phase === 'release') {
            if (mode === 'lost-release') return null;
            if (mode === 'wrong-release') {
              const other = { ...request, connectionGeneration: request.connectionGeneration + 1 };
              await assert.rejects(media.drain(other, signal), /REMOTE_MEDIA_PARTICIPANTS_CHANGED/);
              return sign(null, drainReceiptBytes(other), keys.privateKey).toString('base64url');
            }
            if (mode === 'delayed-release') {
              delayed.resolve();
              await resumed.promise;
            }
          }
          if (request.phase === 'hold') {
            if (mode === 'disconnect') socket.terminate();
            if (mode === 'drop-hold') return null;
            if (mode === 'in-flight') {
              await assert.rejects(media.drain({ ...request, phase: 'release', operation: randomUUID() }, signal));
              await assert.rejects(access().get(4096), /REMOTE_MEDIA_CACHE_CLEARED/);
              await assert.rejects(access().put(bytes, 'image/png'), /REMOTE_MEDIA_CACHE_CLEARED/);
              assert.throws(() => store.recordLocal('device', 'late', bytes, 'image/png'), /REMOTE_MEDIA_CACHE_CLEARED/);
              mode = 'excluded';
            }
            if (mode === 'new-reference') {
              const url = db.prepare('SELECT hash FROM media_blobs WHERE bytes=6').pluck().get();
              assert.equal(typeof url, 'string');
              db.prepare('INSERT INTO messages(content) VALUES (?)').run('cindy-media://blobs/' + url + '.png');
            }
          }
          if (mode === 'late') {
            signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
            delayed.resolve();
            await resumed.promise;
          }
          return mode === 'lost' ? null : prior;
        },
      });
      return process.pid;
    }
    case 'enroll': {
      const frame = {};
      frames.push(frame);
      windows.enroll({ ...input.window, check() {}, frame, signal: new AbortController().signal });
      store.recordLocal('device', input.window.documentId, bytes, 'image/png');
      return sign(null, Buffer.from(JSON.stringify(input.message)), keys.privateKey).toString('base64url');
    }
    case 'write': {
      const open = fs.open;
      const mark = Symbol.for('cindy.testSlowFs');
      const slow = process.env.CINDY_TEST_SLOW_FS === '1';
      let writeMs = 0;
      if (slow) {
        assert.ok(mark in open);
        mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
          const handle = await open(...args);
          if (args[1] === 'wx' && String(args[0]).includes('.tmp-')) {
            const write = handle.writeFile;
            assert.ok(mark in write);
            mock.method(handle, 'writeFile', async (...params: Parameters<typeof write>) => {
              const start = performance.now();
              await write.apply(handle, params);
              if (Buffer.isBuffer(params[0]) && params[0].equals(bytes)) writeMs = performance.now() - start;
            });
          }
          return handle;
        });
      }
      writer = access().put(bytes, 'image/png').then(() => 'published', error => String(error));
      const hash = await Promise.race([written.promise, writer]);
      mock.restoreAll();
      return { hash, pid: process.pid, seed: process.env.CINDY_TEST_SLOW_FS_SEED, writeMs };
    }
    case 'after-disconnect':
      if (socket.readyState !== WebSocket.CLOSED) await new Promise<void>(resolve => socket.once('close', () => resolve()));
      store.recordLocal('device', 'after-close', bytes, 'image/png');
      return count();
    case 'probe':
      try {
        remoteMediaTraffic.capture()();
        store.recordLocal('device', 'probe', bytes, 'image/png');
        return 'available';
      } catch (error) { return String(error); }
    case 'excluded': return mode === 'excluded';
    case 'release-reply': resumed.resolve(); return true;
    case 'waiting': await delayed.promise; return true;
    case 'resume': await cancelled.promise; resumed.resolve(); return true;
    case 'entered': await entered.promise; return count();
    case 'finish': finish.resolve(); return writer;
    case 'new-window': windows.invalidate(); return true;
    case 'refill': store.recordLocal('device', 'later', bytes, 'image/png'); return count();
    case 'read': return (await access().get(4096))?.bytes.equals(bytes) === true;
    case 'mode': mode = input.mode; return count();
    case 'quit':
      finish.resolve();
      resumed.resolve();
      socket?.terminate();
      db.close();
      process.disconnect!();
      return;
    default: assert.fail('unexpected command');
  }
}
process.on('message', async (input: Command) => {
  const value = await handle(input);
  if (input.command !== 'quit') process.send!(value);
});
