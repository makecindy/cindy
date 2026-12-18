import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
import { startRelayServer, type RelayServerHandle } from '../../../../packages/device-link-relay/src/index.ts';
import { createHostRelayHost } from '../device-link/selfHostedRelayHostCore.js';

export interface HostRelayHostAssemblyPorts {
  profileDir: string;
  owner: string;
  onCloseFailed?(error: unknown): void;
}

export function assembleHostRelayHost(ports: HostRelayHostAssemblyPorts) {
  return createHostRelayHost<RelayServerHandle>({
    profileDir: ports.profileDir,
    owner: ports.owner,
    lock(file) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      return createSqliteExclusiveFileLock(file, name => new Database(name, { timeout: 0 }));
    },
    isInitialized: dataDir => fs.existsSync(path.join(dataDir, 'relay-state.json')),
    startServer: options => startRelayServer(options),
    onCloseFailed: ports.onCloseFailed,
  });
}
