import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { createAccountMarketOwnerBridge, type AccountMarketOwnerPorts } from './accountMarketOwnerBridge.js';

type Account = Parameters<NonNullable<AccountMarketOwnerPorts['consumeRestoredNotice']>>[0];
type Owner = ReturnType<AccountMarketOwnerPorts['owner']>;
type Lease = NonNullable<ReturnType<AccountMarketOwnerPorts['admission']>>;
type Shared = 'owner' | 'admission' | 'assertWritable' | 'profileHoldGeneration';

export interface RestoredNoticePorts extends Pick<AccountMarketOwnerPorts, Shared> {
  mode(): 'local' | 'cloud' | 'signed-out';
  watch?(changed: () => void): () => void;
  onStateChange?(restored: boolean): void;
}

export interface RestoredLoginOutcome {
  status: string;
  accountDeletionRestored?: boolean;
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Account or original operation changed');
}

function superseded(): never {
  throwIpcError('PRECONDITION_FAILED', 'Login was superseded by a newer auth action');
}

function same(account: Account, owner: Owner) {
  return account.id === owner.id && account.epoch === owner.epoch && account.realm === owner.realm &&
    account.passportId === owner.passportId;
}

export function createRestoredNoticeOwner(ports: RestoredNoticePorts) {
  const bridges = new Set<ReturnType<typeof createAccountMarketOwnerBridge>>();
  let disposed = false;
  let attempt: object | null = null;
  let flowEpoch = 0;
  let staged = false;
  let active: { account: Account; lease: Lease } | null = null;
  let visible = false;

  function live() {
    if (!active) return false;
    const { account, lease } = active;
    let current = !disposed && ports.mode() === 'cloud' && same(account, ports.owner()) && ports.admission() === lease;
    if (current) {
      try { (lease.assertDeliveryCurrent ?? lease.assertCurrent).call(lease); } catch { current = false; }
    }
    if (!current) active = null;
    return current;
  }

  function settle() {
    const now = live();
    if (now !== visible) {
      visible = now;
      try { ports.onStateChange?.(now); } catch {}
    }
    return now;
  }

  const unwatch = ports.watch?.(() => { settle(); });

  function startLogin() {
    if (disposed) changed();
    const token = {};
    const epoch = ++flowEpoch;
    attempt = token;
    staged = false;
    const current = () => {
      if (disposed || attempt !== token || flowEpoch !== epoch) superseded();
    };
    const end = () => {
      if (attempt !== token) return;
      attempt = null;
      staged = false;
    };
    return {
      epoch,
      accept(outcome: RestoredLoginOutcome) {
        current();
        if ((outcome.status === 'ok' || outcome.status === 'select_account') && outcome.accountDeletionRestored === true) staged = true;
      },
      commit(account: Account, outcome: RestoredLoginOutcome) {
        try {
          current();
          const restored = outcome.accountDeletionRestored === true || staged;
          const lease = ports.admission();
          if (!account.id || !account.passportId || !Number.isSafeInteger(account.epoch) || !lease ||
              ports.mode() !== 'cloud' || !same(account, ports.owner())) changed();
          ports.assertWritable();
          lease.assertCurrent();
          current();
          active = restored ? { account: Object.freeze({ ...account }), lease } : null;
        } finally { end(); }
        return settle();
      },
      cancel: end,
    };
  }

  function consumeForAccount(account: Account) {
    if (disposed || getDeviceLinkInvokeContext()) changed();
    const lease = ports.admission();
    if (!lease || ports.mode() !== 'cloud' || !same(account, ports.owner())) changed();
    if (!settle()) return false;
    ports.assertWritable();
    lease.assertCurrent();
    if (!live()) changed();
    active = null;
    settle();
    return true;
  }

  function bindBridge(rest: Omit<AccountMarketOwnerPorts, Shared | 'consumeRestoredNotice'>) {
    if (disposed) changed();
    const bridge = createAccountMarketOwnerBridge({
      ...rest, consumeRestoredNotice: consumeForAccount,
      owner: () => ports.owner(), admission: () => ports.admission(),
      assertWritable: () => ports.assertWritable(), profileHoldGeneration: () => ports.profileHoldGeneration(),
    });
    bridges.add(bridge);
    async function consumeRestoredNotice(request: HostIpcHandlerContext) {
      if (disposed || getDeviceLinkInvokeContext() || request.caller !== 'local' || !request.nativeHostInstance) changed();
      return bridge.consumeRestoredNotice(request);
    }
    return {
      bridge, consumeRestoredNotice,
      binding(args: readonly unknown[], request: HostIpcHandlerContext) {
        if (args.length !== 0) throwIpcError('INVALID_PARAMS', 'No arguments expected');
        return consumeRestoredNotice(request);
      },
      close() {
        bridges.delete(bridge);
        bridge.close();
      },
    };
  }

  return {
    startLogin,
    consumeForAccount,
    readAuthStateProjection: settle,
    bindBridge,
    dispose() {
      if (disposed) return;
      disposed = true;
      attempt = null;
      staged = false;
      active = null;
      unwatch?.();
      for (const bridge of bridges) bridge.close();
      bridges.clear();
      settle();
    },
  };
}
