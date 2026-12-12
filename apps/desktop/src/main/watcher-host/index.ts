import path from 'node:path';
import { createRequire } from 'node:module';
import { app, utilityProcess } from 'electron';

import { createLogger } from '../logger.js';
import { WatcherHostClient } from './WatcherHostClient.js';
import { WATCHER_HOST_ENV_PARCEL_MODULE } from './protocol.js';

export type {
  WatcherHostSubscription,
  WatcherHostEventsHandler,
  WatcherHostErrorHandler,
} from './WatcherHostClient.js';
export type { WatchedFsEvent } from './protocol.js';

const log = createLogger('watcher-host');

const _require = createRequire(__filename);

function resolveParcelModulePath(): string | undefined {
  try {
    return _require.resolve('@parcel/watcher');
  } catch (err) {
    log.warn('resolve @parcel/watcher from main failed, host will bare-require', err);
    return undefined;
  }
}

function forkWatcherHost(): ReturnType<typeof utilityProcess.fork> {
  const entry = path.join(__dirname, 'watcherHostProcess.js');
  const parcelModulePath = resolveParcelModulePath();
  const child = utilityProcess.fork(entry, [], {
    serviceName: 'xdt-watcher-host',
    env: {
      ...process.env,
      ...(parcelModulePath ? { [WATCHER_HOST_ENV_PARCEL_MODULE]: parcelModulePath } : {}),
    },
  });
  log.info(`watcher host forked: ${entry}`);
  return child;
}

export const watcherHostClient = new WatcherHostClient({
  fork: forkWatcherHost,
  log,
});

app.once('before-quit', () => {
  watcherHostClient.dispose();
});
