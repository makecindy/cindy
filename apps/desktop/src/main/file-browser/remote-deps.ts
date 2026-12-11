import * as fsSync from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import {
  installFileServiceBundle,
  probeFileService,
} from '@cindy/maker-remote-ssh';

import { createLogger } from '../logger.js';
import {
  ensureRemoteHostReady,
  getRemoteSshPool,
  setRemoteFileBrowserEndpointInvalidator,
} from '../remote-ssh/index.js';
import { RemoteFileBrowserManager } from './remote.js';

const log = createLogger('file-browser/remote-deps');

export function resolveFileServiceBundlePath(): string {
  const appPath = app.getAppPath();
  const candidates = [
    path.join(appPath, '..', '..', 'packages', 'remote-file-service', 'dist', 'file-service.mjs'),
    path.join(process.resourcesPath ?? '', 'remote-file-service', 'file-service.mjs'),
    path.join(`${appPath}.unpacked`, 'packages', 'remote-file-service', 'dist', 'file-service.mjs'),
  ];
  for (const candidate of candidates) {
    try {
      const st = fsSync.statSync(candidate);
      if (st.isFile() && st.size > 0) return candidate;
    } catch {
    }
  }
  throw new Error(
    `file-service.mjs bundle not found in any of: ${candidates.join(' | ')} — ` +
      'packaging needs to ship packages/remote-file-service/dist/file-service.mjs as extraResource',
  );
}

let manager: RemoteFileBrowserManager | null = null;

setRemoteFileBrowserEndpointInvalidator(async (hostId) => {
  if (manager) await manager.disposeHost(hostId);
});

export function getRemoteFileBrowser(): RemoteFileBrowserManager {
  if (manager) return manager;
  manager = new RemoteFileBrowserManager({
    ensureHostReady: (hostId) => ensureRemoteHostReady(hostId),
    getHost: (hostId) => {
      const host = getRemoteSshPool().get(hostId);
      if (!host) throw new Error(`remote host not found in pool: ${hostId}`);
      return host;
    },
    probe: async (hostId) => {
      const host = getRemoteSshPool().get(hostId);
      if (!host) throw new Error(`remote host not found in pool: ${hostId}`);
      return probeFileService(host);
    },
    install: async (hostId) => {
      const host = getRemoteSshPool().get(hostId);
      if (!host) throw new Error(`remote host not found in pool: ${hostId}`);
      const bundlePath = resolveFileServiceBundlePath();
      log.info('installing file-service bundle', { hostId, bundlePath });
      return installFileServiceBundle(host, { bundlePath });
    },
  });
  return manager;
}

export async function disposeRemoteFileBrowser(): Promise<void> {
  if (!manager) return;
  await manager.disposeAll();
  manager = null;
}
