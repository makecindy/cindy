import { closeSync, constants, mkdtempSync, openSync, rmSync } from 'node:fs';
import path from 'node:path';
import { app, utilityProcess } from 'electron';

import { createLogger } from '../logger.js';
import { setPathWatchBackend } from '../pathWatch.js';
import { PathWatchClient } from './PathWatchClient.js';
import type { PathWatchMessage } from './protocol.js';

let client: PathWatchClient | null = null;

export function installPathWatchHost(): void {
  if (process.platform !== 'darwin' || client) return;
  const log = createLogger('path-watch-host');
  client = new PathWatchClient({
    ready: app.whenReady(),
    assertReadable: target => closeSync(openSync(target, constants.O_RDONLY | constants.O_NONBLOCK)),
    createProbeDir: () => mkdtempSync(path.join(app.getPath('temp'), 'cindy-path-watch-')),
    removeProbeDir: directory => {
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch (error) {
        log.warn('path watch probe directory was not removed', { code: (error as NodeJS.ErrnoException).code ?? 'unknown' });
      }
    },
    fork: probeDir => {
      const child = utilityProcess.fork(path.join(__dirname, 'pathWatchProcess.js'), [probeDir], {
        serviceName: 'cindy-path-watch',
      });
      child.on('error', type => log.warn('path watch process reported a fatal error', { type }));
      return {
        postMessage: message => child.postMessage(message),
        onMessage: listener => { child.on('message', message => listener(message as PathWatchMessage)); },
        onExit: listener => { child.on('exit', listener); },
        kill: () => { child.kill(); },
      };
    },
    log,
  });
  setPathWatchBackend(client.watch);
}

export function disposePathWatchHost(): void {
  client?.dispose();
}
