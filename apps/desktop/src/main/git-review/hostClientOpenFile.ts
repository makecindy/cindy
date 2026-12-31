import fs from 'node:fs/promises';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import {
  findHostIpcEntry, matchesHostIpcOwnerStamp, type HostIpcEntry, type HostIpcOwnerStamp,
} from '@cindy/maker-shared/host-ipc-registry';
import type { HostIpcProxy } from '../host-ipc-proxy.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { assertNoSelectedRepoPath } from './multiRepoCore.js';
import { parseOpenFilePayload } from './readCore.js';

export const GIT_REVIEW_OPEN_TARGET = 'git-review:open-target';

export interface HostClientOpenFilePorts {
  check(): void;
  resolve(entry: HostIpcEntry, input: { sessionId: string; path: string }): Promise<unknown>;
  isFile(target: string): Promise<boolean>;
  open(target: string): Promise<string>;
}

export async function runHostClientOpenFile(payload: unknown, ports: HostClientOpenFilePorts): Promise<void> {
  ports.check();
  assertNoSelectedRepoPath(payload, 'UNSUPPORTED_CAPABILITY', 'Repository selection is not supported in host client mode');
  const input = parseOpenFilePayload(payload);
  const reply = await ports.resolve(findHostIpcEntry(GIT_REVIEW_OPEN_TARGET)!, input);
  ports.check();
  const target = (reply as { targetReal?: unknown } | null)?.targetReal;
  if (typeof target !== 'string' || !path.isAbsolute(target)) {
    throwIpcError('INTERNAL', 'The Host returned an invalid file to open');
  }
  if (!(await ports.isFile(target))) throwIpcError('PRECONDITION_FAILED', 'Path is not a file');
  ports.check();
  const failure = await ports.open(target);
  if (failure) throwIpcError('INTERNAL', failure);
}

export async function isLocalRegularFile(target: string): Promise<boolean> {
  try {
    return (await fs.lstat(target)).isFile();
  } catch {
    return false;
  }
}

export interface HostClientOpenFileDeps {
  proxy(): Pick<HostIpcProxy, 'invoke'> | undefined;
  readOwner(): HostIpcOwnerStamp;
  boundaryPending(): boolean;
  windowOf(sender: IpcMainInvokeEvent['sender']): { isDestroyed(): boolean } | null;
  openPath(target: string): Promise<string>;
  isFile?(target: string): Promise<boolean>;
}

export function createHostClientOpenFile(deps: HostClientOpenFileDeps) {
  return (event: IpcMainInvokeEvent, payload: unknown): Promise<void> => {
    const owner = deps.readOwner();
    const window = deps.windowOf(event.sender);
    return runHostClientOpenFile(payload, {
      check() {
        assertTrustedAppRendererEvent(event);
        if (!matchesHostIpcOwnerStamp(owner, deps.readOwner())) {
          throwIpcError('OWNER_CHANGED', 'Open file account changed');
        }
        if (!owner.dataOwnerId || !window || window.isDestroyed() || event.sender.isDestroyed() || deps.boundaryPending()) {
          throwIpcError('PRECONDITION_FAILED', 'Open file request expired');
        }
      },
      resolve(entry, input) {
        const proxy = deps.proxy();
        if (!proxy) throwIpcError('UNSUPPORTED_CAPABILITY', `Capability ${entry.channel} is not available`);
        return proxy.invoke(entry, [input]);
      },
      isFile: deps.isFile ?? isLocalRegularFile,
      open: deps.openPath,
    });
  };
}
