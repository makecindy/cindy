import { createRemotePrecreatedLedger, type LedgerStoreLike } from './remotePrecreatedWorktreeLedgerCore.js';
import { ipcMain } from 'electron';
import Store from 'electron-store';

import {
  getActiveAppSession,
  ownerScopedUserDataPath,
} from './appSessionState.js';
import { assertTrustedAppRendererEvent } from './security/trustedAppRenderer.js';
import { throwIpcError } from './utils/ipcValidate.js';
import {
  REMOTE_PRECREATED_WORKTREE_LEDGER_CHANNELS,
  coercePendingRemotePrecreatedWorktree,
  coercePendingRemotePrecreatedWorktreeTarget,
  type PendingRemotePrecreatedWorktree,
  type RemotePrecreatedWorktreeLedgerSnapshot,
} from '../shared/remotePrecreatedWorktreeLedger.js';

interface RemotePrecreatedWorktreeLedgerShape {
  records: PendingRemotePrecreatedWorktree[];
}

let storeInstance: LedgerStoreLike | null = null;
let storePath: string | null = null;
function currentOwnerId(): string | null {
  const ownerId = getActiveAppSession().dataOwnerId;
  return typeof ownerId === 'string' && ownerId.trim().length > 0
    ? ownerId
    : null;
}

function currentStorePath(): string {
  return ownerScopedUserDataPath('remote-precreated-worktree-ledger');
}

function getStore(): LedgerStoreLike {
  if (storeInstance && storePath === '__testing__') return storeInstance;
  const nextPath = currentStorePath();
  if (!storeInstance || storePath !== nextPath) {
    storeInstance = new Store<RemotePrecreatedWorktreeLedgerShape>({
      name: 'remote-precreated-worktree-ledger',
      cwd: nextPath,
      defaults: { records: [] },
      schema: {
        records: {
          type: 'array',
          items: { type: 'object' },
        },
      },
    });
    storePath = nextPath;
  }
  return storeInstance;
}

const ledger = createRemotePrecreatedLedger(currentOwnerId, getStore);
export const {
  listRemotePrecreatedWorktreeLedger,
  registerRemotePrecreatedWorktreeLedgerRecord,
  forgetRemotePrecreatedWorktreeLedgerRecord,
} = ledger;

export function registerRemotePrecreatedWorktreeLedgerIpc(): void {
  ipcMain.handle(
    REMOTE_PRECREATED_WORKTREE_LEDGER_CHANNELS.LIST,
    (event): RemotePrecreatedWorktreeLedgerSnapshot => {
      assertTrustedAppRendererEvent(event);
      return listRemotePrecreatedWorktreeLedger();
    },
  );
  ipcMain.handle(
    REMOTE_PRECREATED_WORKTREE_LEDGER_CHANNELS.REGISTER,
    (event, rawRecord: unknown): { persisted: boolean } => {
      assertTrustedAppRendererEvent(event);
      if (!coercePendingRemotePrecreatedWorktree(rawRecord)) {
        throwIpcError('INVALID_PARAMS', 'invalid remote pre-created worktree record');
      }
      return {
        persisted: registerRemotePrecreatedWorktreeLedgerRecord(rawRecord),
      };
    },
  );
  ipcMain.handle(
    REMOTE_PRECREATED_WORKTREE_LEDGER_CHANNELS.FORGET,
    (event, rawTarget: unknown): { persisted: boolean } => {
      assertTrustedAppRendererEvent(event);
      if (!coercePendingRemotePrecreatedWorktreeTarget(rawTarget)) {
        throwIpcError('INVALID_PARAMS', 'invalid remote pre-created worktree target');
      }
      return {
        persisted: forgetRemotePrecreatedWorktreeLedgerRecord(rawTarget),
      };
    },
  );
}

export const __testing = {
  setStore: (store: LedgerStoreLike | null): void => {
    storeInstance = store;
    storePath = store ? '__testing__' : null;
  },
  resetMemory: (): void => {
    ledger.resetMemory();
  },
};
