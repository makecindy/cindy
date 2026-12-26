import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { isProviderShareHostCommandAction, PROVIDER_SHARE_HOST_READ_ACTIONS } from '@cindy/maker-shared/provider-share-host-contract';
import { parseProviderSharePureNodeCommand } from '../../../../desktop/src/main/device-link/providerShareManagementRuntimeCore.js';
import {
  executeProviderShareRunLimitsCommand,
  parseProviderShareRunLimitsCommand,
  type ProviderShareRunLimitsPorts,
} from '../../../../desktop/src/main/device-link/providerShareRunLimitsCore.js';
import type { RemoteAgentLimitUsage } from '../../../../desktop/src/shared/remoteAgentLimits.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';

export const PROVIDER_SHARE_IPC_NOTES = {
  contract: 'H3：provider-share:command 与 provider-share:export-roster 同包声明。声明一进主干，客户端模式下桌面就退役旧分享运行时，所以只能和 H1、H2、H4 与桌面半边在同一张切换单里合入。',
  instance: '命令执行与名单读取都交给入口装配按当前分享会话给出的实例：命令走来宾目录命令（纯节点动作交管理源，其余按本机路由表分派到会话的本机端口），名单走同一会话的事件实例。这里不另起命令表。',
  ready: '实例没接上时两条通道都明确报 PRECONDITION_FAILED，不回落旧处理，也不给默认值；实例自身失权抛出的错误原样上抛。',
  caller: '只接本机原生窗口文档：设备链路转进来的、没有窗口绑定、没有回包核对或属主戳与当前属主不一致的调用，都在碰实例之前拒绝。',
  pinned: '每次调用钉住当时的实例，回包前实例被替换或摘除，回包作废；名单读取每次 await 后由 assertCaller 重核窗口、属主与实例。',
  hold: 'hold 期间写入准入拒绝 PROVIDER_SHARE_HOST_READ_ACTIONS 以外的全部动作，分享实例一次都不被调用。get-visibility、get-run-limits 越过写入准入，但始终经独立读取端口作答，不经分享实例，只读属主目录下的可见性与限额文件，再加上本进程运行表的实时计数，不写文件、不改状态、不触发刷新或 marker 写入。shared-provider-ids 读的是会话里的名单，hold 时照旧明确报错，不回空名单；其余动作即使名字叫 get 也有副作用，仍按写入拒绝。',
  reads: 'get-visibility、get-run-limits 只由独立读取端口作答：读取端口没接上时明确报未就绪，即使分享实例在位也不落到实例上。',
} as const;

export interface ProviderShareIpcRosterRow {
  readonly shareId: string;
  readonly memberId: string;
  readonly displayName: string;
  readonly note: string;
  readonly status: string;
}

export interface ProviderShareIpcRosterSnapshot {
  readonly providerId: string;
  readonly generation: string;
  readonly rows: readonly ProviderShareIpcRosterRow[];
  readonly membership: string;
}

export interface ProviderShareIpcInstance {
  command(args: readonly unknown[], caller: HostIpcHandlerContext): Promise<unknown>;
  readonly roster: {
    read(providerId: string, assertCaller: () => void): Promise<ProviderShareIpcRosterSnapshot>;
  };
}

export type ProviderShareHostReadAction = (typeof PROVIDER_SHARE_HOST_READ_ACTIONS)[number];
export type ProviderShareIpcRead = (raw: Readonly<Record<string, unknown>>, assertCaller: () => void) => Promise<unknown>;
export type ProviderShareIpcReads = Readonly<Record<ProviderShareHostReadAction, ProviderShareIpcRead>>;

export interface ProviderShareIpcPorts {
  instance(): ProviderShareIpcInstance | null;
  reads?(): ProviderShareIpcReads | null;
  remote(): boolean;
  window(caller: HostIpcHandlerContext): void;
  owner(): HostIpcOwnerStamp | null;
}

export interface ProviderShareStandaloneReadSources {
  readonly visibility: { read(providerId: string): unknown };
  readonly limits: Pick<ProviderShareRunLimitsPorts, 'read'>;
  runHost(): { limitUsage(): RemoteAgentLimitUsage } | null;
}

function liveRunUsage(sources: ProviderShareStandaloneReadSources): RemoteAgentLimitUsage {
  const unavailable = () => throwIpcError('PRECONDITION_FAILED', 'Remote task usage is unavailable on this computer');
  const host = sources.runHost() ?? unavailable();
  const { total, devices, largestDevice } = host.limitUsage();
  if (![total, devices, largestDevice].every(n => Number.isSafeInteger(n) && n >= 0)
    || devices > total || largestDevice > total || host !== sources.runHost()) unavailable();
  return { total, devices, largestDevice };
}

export function createProviderShareStandaloneReads(sources: ProviderShareStandaloneReadSources): ProviderShareIpcReads {
  return {
    async 'get-visibility'(raw, assertCaller) {
      const command = parseProviderSharePureNodeCommand({ ...raw });
      if (command.action !== 'get-visibility') throwIpcError('INVALID_PARAMS', 'Unknown command');
      assertCaller();
      const result = sources.visibility.read(command.providerId);
      assertCaller();
      return result;
    },
    async 'get-run-limits'(raw, assertCaller) {
      const command = parseProviderShareRunLimitsCommand(raw);
      if (command.action !== 'get-run-limits') throwIpcError('INVALID_PARAMS', 'Unknown command');
      return executeProviderShareRunLimitsCommand(command, {
        read: () => sources.limits.read(),
        save: () => throwIpcError('PERMISSION_DENIED', 'Read-only provider share action'),
        usage: () => liveRunUsage(sources),
      }, assertCaller);
    },
  };
}

export function createProviderShareIpc(ports: ProviderShareIpcPorts) {
  function assertOwner(caller: HostIpcHandlerContext) {
    const current = ports.owner();
    if (!current?.dataOwnerId || !matchesHostIpcOwnerStamp(caller.owner, current)) throwIpcError('OWNER_CHANGED', 'Active account changed');
  }

  function admitCaller(caller: HostIpcHandlerContext): (check: () => boolean) => void {
    if (ports.remote()) throwIpcError('PERMISSION_DENIED', 'Provider sharing is local only');
    const register = caller.registerReplyCheck;
    if (caller.caller !== 'local' || !caller.callerDocument || !register) {
      return throwIpcError('PERMISSION_DENIED', 'Provider sharing document is unavailable');
    }
    ports.window(caller);
    caller.signal.throwIfAborted();
    assertOwner(caller);
    return register;
  }

  function admit(caller: HostIpcHandlerContext): ProviderShareIpcInstance {
    const register = admitCaller(caller);
    const instance = ports.instance();
    if (!instance) return throwIpcError('PRECONDITION_FAILED', 'Provider sharing is not ready on this computer');
    register(() => ports.instance() === instance);
    return instance;
  }

  async function command(args: readonly unknown[], caller: HostIpcHandlerContext): Promise<unknown> {
    const raw = args[0];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !isProviderShareHostCommandAction((raw as { action?: unknown }).action)) {
      throwIpcError('INVALID_PARAMS', 'Unknown command');
    }
    const action = (raw as { action: string }).action;
    if ((PROVIDER_SHARE_HOST_READ_ACTIONS as readonly string[]).includes(action)) {
      const register = admitCaller(caller);
      const reads = ports.reads?.() ?? null;
      if (!reads) return throwIpcError('PRECONDITION_FAILED', 'Provider sharing is not ready on this computer');
      const assertCaller = () => {
        caller.signal.throwIfAborted();
        caller.assertCallerAuthorized?.();
        ports.window(caller);
        assertOwner(caller);
        if (ports.reads?.() !== reads) throwIpcError('PRECONDITION_FAILED', 'Provider sharing changed');
      };
      register(() => { try { assertCaller(); return true; } catch { return false; } });
      return reads[action as ProviderShareHostReadAction](raw as Record<string, unknown>, assertCaller);
    }
    const instance = admit(caller);
    return instance.command(args, caller);
  }

  async function exportRoster(args: readonly unknown[], caller: HostIpcHandlerContext): Promise<ProviderShareIpcRosterSnapshot> {
    const [providerId, owner] = args;
    if (typeof providerId !== 'string' || !providerId.trim() || providerId.length > 256) {
      throwIpcError('INVALID_PARAMS', 'Invalid roster export request');
    }
    if (!matchesHostIpcOwnerStamp(owner, caller.owner)) throwIpcError('OWNER_CHANGED', 'Active account changed');
    const instance = admit(caller);
    return instance.roster.read(providerId, () => {
      caller.signal.throwIfAborted();
      caller.assertCallerAuthorized?.();
      ports.window(caller);
      assertOwner(caller);
      if (ports.instance() !== instance) throwIpcError('PRECONDITION_FAILED', 'Provider sharing changed');
    });
  }

  return { command, exportRoster };
}

export type ProviderShareIpc = ReturnType<typeof createProviderShareIpc>;
