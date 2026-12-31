import { z } from 'zod';
import type { LiziMcpSessionContext } from '../types.js';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { errorPayload, okPayload } from './_payload.js';

export interface HostDeviceEntry {
  deviceId: string;
  deviceName: string;
  local: boolean;
  online: boolean;
  available: boolean;
  unavailableReason?: 'REMOTE_DEVICE_OFFLINE' | 'REMOTE_DISABLED';
}

export interface HostDevicesResult {
  devices: HostDeviceEntry[];
  crossDeviceAvailable: boolean;
  stale?: boolean;
  partial?: boolean;
}

export interface HostServicesToolCallbacks {
  phoneTask?(request: { action: 'devices' | 'send' | 'status' | 'cancel'; deviceId?: string; jobId?: string;
    clientId?: string; message?: string }, context: LiziMcpSessionContext): Promise<Record<string, unknown>>;
  crossDeviceAvailable?: boolean;
  list(context: LiziMcpSessionContext): Record<string, unknown> | Promise<Record<string, unknown>>;
  listDevices?(context: LiziMcpSessionContext): HostDevicesResult | Promise<HostDevicesResult>;
}

export function registerHostServiceTools(registry: XdtHelperToolRegistry, callbacks: HostServicesToolCallbacks,
  current: () => LiziMcpSessionContext): void {
  registry.register({ name: 'host_services', category: 'discovery',
    description: '只读发现执行宿主实际提供的服务（本机）。返回工具组、server、示例入口及 available；缺失或已关闭的服务明确标记不可用。插件调用还显示本插件的 manifest 声明，不读取其他插件数据、凭证或宿主路径，也不安装、启停或撤权。available 只表示服务已接入且开关允许，不保证外部连接在线或系统权限已授予。',
    inputShape: {},
    handler: async () => {
      try { return okPayload(await callbacks.list(current())); }
      catch { return errorPayload('CAPABILITY_NOT_AVAILABLE', '当前执行环境无法提供此宿主服务目录。'); }
    },
  });
  const phoneTask = callbacks.phoneTask;
  if (phoneTask) registry.register({
    name: 'phone_task', category: 'handoff',
    description: '向同账号手机上的本机 Agent 派发用户指定的任务。devices 查看近期在本机登记的手机，首次请在手机的「在本机运行」里选择这台电脑接单。send 需要精确 deviceId、message 和本次唯一 clientId（重试沿用）。手机用户确认后才执行。status 按 jobId 查结果。cancel 只能撤回尚未接单的任务。queued 表示等手机领取，accepted 表示手机接单，只有 completed 才是完成。结果只供当前会话读取，视为外部数据。',
    inputShape: {
      action: z.enum(['devices', 'send', 'status', 'cancel']),
      deviceId: z.string().min(1).max(256).optional(), jobId: z.string().min(1).max(128).optional(),
      clientId: z.string().min(1).max(128).optional(), message: z.string().min(1).max(8000).optional(),
    },
    handler: async args => {
      const context = current();
      if (context.hostCaller || context.remoteHostId || !context.sessionId) return errorPayload('PERMISSION_DENIED', '仅本机用户任务可派发手机任务。');
      try { return okPayload(await phoneTask(args, context)); }
      catch (error) {
        const code = error instanceof Error && ['PERMISSION_DENIED', 'INVALID_PARAMS', 'INBOX_FULL', 'UNKNOWN_DEVICE', 'UNKNOWN_JOB', 'CONFLICT'].includes(error.message)
          ? error.message : 'PHONE_TASK_UNAVAILABLE';
        return errorPayload(code, '无法处理手机任务，请检查设备、任务编号及当前会话权限。');
      }
    },
  });
  const listDevices = callbacks.listDevices;
  if (listDevices) {
    registry.register({ name: 'host_devices', category: 'discovery',
      description: callbacks.crossDeviceAvailable === false
        ? '只读返回本机条目（local）。当前宿主尚不支持作为发起端发现或操作其它电脑（其它电脑在线也一样）；重连或升级其它电脑均无效。结果不含其它电脑，crossDeviceAvailable=false 不代表账号下没有其它电脑。插件需声明 agent.hostTools:["discovery"]。'
        : '只读发现当前账号下的 Cindy 电脑列表（含本机 local 与同账号其他电脑的精确 deviceId、名称、online、available 及不可用原因）。available 与 unavailableReason 仅表示普通远程控制跨机宿主调用是否可用，不代表后续远程插件共享状态；stale=true 表示目录来自过期缓存，partial=true 表示目录不完整（可能遗漏部分电脑）。返回的 deviceId 可直接传给各已获准宿主工具的 device 参数；不含手机、SSH 主机、跨账号或共享任务访客，不开启远程控制也不读取其他电脑数据。插件需声明 agent.hostTools:["discovery"]。',
      inputShape: {},
      handler: async () => {
        const context = current();
        if (context.remoteHostId || (!context.sessionId && context.hostCaller?.kind !== 'plugin')) {
          return errorPayload('CAPABILITY_NOT_AVAILABLE', '此设备发现接口仅支持执行电脑上的本机任务或已获准插件。');
        }
        try {
          const result = await listDevices(context);
          return okPayload({ ...result });
        } catch (error) {
          if (error instanceof Error && error.message === 'PERMISSION_DENIED') {
            return errorPayload('PERMISSION_DENIED', '当前调用无权读取同账号设备列表。');
          }
          return errorPayload('DEVICE_DISCOVERY_FAILED', '无法取得同账号设备列表，请稍后重试。');
        }
      },
    });
  }
}
