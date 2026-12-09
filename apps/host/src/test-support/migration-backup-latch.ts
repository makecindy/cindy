// Only installed by the cold-start integration test in its private Host process.
import '../loaders/test-slow-fs.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import Database from 'better-sqlite3';
import { getDbMigrationStartupProgress } from '../../../desktop/src/main/localDb/dbMigrationStartupState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';

const copying = new AsyncLocalStorage<boolean>();
const backup = Database.prototype.backup;
Database.prototype.backup = function (filename, options) {
  return copying.run(true, () => backup.call(this, filename, options));
};
const schedule = globalThis.setImmediate;
let resumed = false;
globalThis.setImmediate = Object.assign(function (cb: (...args: any[]) => void, ...args: any[]) {
  const state = copying.getStore() && getDbMigrationStartupProgress();
  if (!resumed && state && state.copiedBytes > 0 && state.copiedBytes < state.totalBytes) {
    resumed = true;
    process.once('message', () => schedule(cb, ...args));
    process.send!({ state, installed: !!getCurrentDbClientSnapshot() });
    return;
  }
  return schedule(cb, ...args);
}, schedule) as typeof setImmediate;

const nativeFetch = globalThis.fetch;
globalThis.fetch = (resource, options) => {
  const url = new URL(resource instanceof Request ? resource.url : String(resource));
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('Non-loopback transport in fixture');
  return nativeFetch(resource, options);
};

await import('../main.js');
