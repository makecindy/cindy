import { DeviceLinkError, type InvokeResultPayload } from '@cindy/device-link';
import type { MobileAgentCapabilities } from '@cindy/maker-shared/agent-capabilities';
import { parseScheduleUnsupportedReason } from '@cindy/maker-shared/schedule-errors';
import type {
  SchedulerDevice,
  SchedulerDeviceDirectorySnapshot,
  SchedulerRemoteDeps,
  SchedulerRemoteOp,
  SchedulerRemoteWriteOp,
} from '@cindy/mcps';
import { classifyRemoteHistoryError } from './remoteChatHistory.js';
import { scheduleRefusalLabel } from './scheduleRefusalLabelsCore.js';

const CHANNELS: Record<SchedulerRemoteOp, string> = {
  list: 'maker:schedule:list',
  get: 'maker:schedule:get',
  'list-runs': 'maker:schedule:list-runs',
  create: 'maker:schedule:create',
  update: 'maker:schedule:update',
  pause: 'maker:schedule:pause',
  resume: 'maker:schedule:resume',
  delete: 'maker:schedule:delete',
  'run-now': 'maker:schedule:run-now',
  'webhook-restore': 'maker:schedule:webhook-restore',
};

const MESSAGES: Record<string, string> = {
  REMOTE_DEVICE_OFFLINE: '目标电脑不在线',
  REMOTE_DISABLED: '目标电脑未开启远程控制',
  REMOTE_ACCESS_REVOKED: '目标电脑已撤销对本机的授权',
  REMOTE_LINK_REQUIRED: '与目标电脑的连接已关闭',
  DEVICE_LINK_NOT_READY: '设备互联暂未就绪',
  REMOTE_UNSUPPORTED: '目标电脑的版本不支持远程管理定时任务',
  REMOTE_TIMEOUT: '目标电脑没有在限定时间内回应；写操作可能已生效，重试前请先查询确认',
  HOST_NOT_READY: '目标电脑的定时任务服务尚未就绪',
  REMOTE_RESULT_UNKNOWN: '没有收到目标电脑的可信回执；写操作可能已生效，重试前请先查询确认',
};

const WRITE_OPS: ReadonlySet<SchedulerRemoteOp> = new Set([
  'create',
  'update',
  'pause',
  'resume',
  'delete',
  'run-now',
  'webhook-restore',
]);

const POST_HANDLER_REJECTION = '[NOT_FOUND] Session does not exist';

function isRejectedBeforeWrite(message: string): boolean {
  return (
    /\[INVALID_PARAMS]/.test(message) ||
    /\[NOT_FOUND]/.test(message) ||
    /\[INTERNAL] scheduler not ready:/.test(message)
  );
}

function unknownOutcome(op: SchedulerRemoteOp): { ok: false; code: string; message: string } {
  return WRITE_OPS.has(op)
    ? { ok: false, code: 'REMOTE_RESULT_UNKNOWN', message: MESSAGES.REMOTE_RESULT_UNKNOWN }
    : { ok: false, code: 'REMOTE_UNAVAILABLE', message: '暂时无法取得目标电脑的结果' };
}

function failure(code: string, message: string, translate?: (key: string) => string): { ok: false; code: string; message: string } {
  const classified = classifyRemoteHistoryError(code, message);
  const errorCode =
    classified.errorCode === 'INVALID_ARGS' ? 'INVALID_PARAMS' : classified.errorCode;
  const reason = errorCode === 'INVALID_PARAMS' ? parseScheduleUnsupportedReason(classified.message) : undefined;
  return { ok: false, code: errorCode, message: reason
    ? scheduleRefusalLabel(reason, translate)
    : MESSAGES[errorCode] ?? classified.message };
}

export function createSchedulerRemoteDeps(deps: {
  readOnly?: boolean;
  allowedWriteOps?: readonly SchedulerRemoteWriteOp[];
  isAvailable?(): boolean;
  listDevices(): Promise<SchedulerDevice[]>;
  listDeviceDirectory?(): Promise<SchedulerDeviceDirectorySnapshot>;
  captureAccess(): () => void;
  captureInvocationGuard?(): (() => void) | undefined;
  translate?(key: string): string;
  invoke(
    deviceId: string,
    channel: string,
    args: unknown[],
    options?: { preSend?: () => void },
  ): Promise<InvokeResultPayload>;
}): SchedulerRemoteDeps {
  return {
    ...(deps.readOnly ? { readOnly: true } : {}),
    ...(deps.allowedWriteOps?.length ? { allowedWriteOps: [...deps.allowedWriteOps] } : {}),
    ...(deps.isAvailable ? { isAvailable: deps.isAvailable } : {}),
    listDevices: deps.listDevices,
    ...(deps.listDeviceDirectory ? { listDeviceDirectory: deps.listDeviceDirectory } : {}),
    async invoke(deviceId, op, args) {
      if (
        deps.readOnly
        && WRITE_OPS.has(op)
        && !deps.allowedWriteOps?.includes(op as SchedulerRemoteWriteOp)
      ) {
        return {
          ok: false,
          code: 'REMOTE_UNSUPPORTED',
          message: '当前宿主不支持操作其它电脑上的定时任务',
        };
      }
      let assertCurrent: () => void;
      try {
        const access = deps.captureAccess();
        const invocation = deps.captureInvocationGuard?.();
        assertCurrent = invocation ? () => { access(); invocation(); } : access;
      } catch {
        return {
          ok: false,
          code: 'DEVICE_LINK_NOT_READY',
          message: MESSAGES.DEVICE_LINK_NOT_READY,
        };
      }
      let response: InvokeResultPayload;
      let operationStarted = false;
      try {
        let invokeArgs = args;
        const patch = op === 'update' ? args[1] as Record<string, unknown> | undefined : undefined;
        const input = op === 'create' ? args[0] as Record<string, unknown> | undefined : patch;
        const needsGroupDelivery = (op === 'create' || op === 'update') && input?.groupDelivery !== undefined;
        const needsWebhook = input?.webhookTrigger !== undefined;
        const pluginEvents = (input?.webhookTrigger as { source?: { preset?: unknown } } | null | undefined)?.source?.preset === 'plugin';
        const webhookMaxRuns = (input?.webhookTrigger as { maxRuns?: unknown } | null | undefined)?.maxRuns;
        const needsWebhookMaxRuns = webhookMaxRuns !== undefined && webhookMaxRuns !== null;
        const needsModelGroup = typeof input?.modelGroup === 'string' && input.modelGroup.trim() !== '';
        const needsModelSelection = patch?.modelAgentKind != null;
        const needsLocationSelection = patch && (Object.prototype.hasOwnProperty.call(patch, 'modelAgentDeviceId')
          || ['modelAgentKind', 'model', 'providerId', 'effort'].some((key) => patch[key] === null));
        const needsRemoteAgent = !!input?.agentDeviceId || !!input?.modelAgentDeviceId;
        const requestsDesktopNotification = (input?.notify as { desktop?: unknown } | undefined)?.desktop === true;
        const selectsLocalModel = !patch?.modelAgentDeviceId && !patch?.agentDeviceId;
        if (op === 'create' || needsModelSelection || needsLocationSelection || needsRemoteAgent
          || needsWebhook || needsGroupDelivery || needsModelGroup || input?.prTrigger !== undefined || requestsDesktopNotification) {
          const capabilities = await deps.invoke(deviceId, 'maker:get-capabilities', ['claude-code'], { preSend: assertCurrent });
          assertCurrent();
          const supported = capabilities.ok ? capabilities.result as Pick<MobileAgentCapabilities, 'supportsScheduleDesktopNotification'> & {
            supportsScheduleModelSelection?: boolean;
            supportsScheduleAgentDeviceSelection?: boolean;
            supportsScheduleLocalModelSelection?: boolean;
            supportsRemoteScheduleDirectoryCheck?: boolean;
            supportsSchedulePrTrigger?: boolean;
            supportsScheduleWebhookTrigger?: boolean;
            supportsSchedulePluginEventTrigger?: boolean;
            supportsScheduleWebhookMaxRuns?: boolean;
            supportsScheduleModelGroup?: boolean;
            supportsScheduleGroupDelivery?: boolean;
          } | null : null;
          if ((requestsDesktopNotification || needsGroupDelivery) && !capabilities.ok) {
            return failure(capabilities.error.code, capabilities.error.message, deps.translate);
          }
          if (needsGroupDelivery && supported?.supportsScheduleGroupDelivery !== true) {
            return { ok: false, code: 'REMOTE_UNSUPPORTED', message: '目标电脑的版本不支持自动化群聊投递，请先更新目标电脑' };
          }
          if (op === 'create' && supported?.supportsRemoteScheduleDirectoryCheck !== true) {
            return { ok: false, code: 'REMOTE_UNSUPPORTED', message: '目标电脑的版本不支持远程创建定时任务，请先更新目标电脑' };
          }
          if (needsRemoteAgent && supported?.supportsScheduleAgentDeviceSelection !== true) {
            return { ok: false, code: 'REMOTE_UNSUPPORTED',
              message: scheduleRefusalLabel('agent-location', deps.translate) };
          }
          if (requestsDesktopNotification && supported?.supportsScheduleDesktopNotification === false) {
            return { ok: false, code: 'INVALID_PARAMS',
              message: scheduleRefusalLabel('desktop-notifications', deps.translate) };
          }
          if (op === 'create' && input && typeof input === 'object' && !Array.isArray(input)) {
            const notify = input.notify as { desktop?: boolean; feishu?: boolean } | undefined;
            invokeArgs = [{ ...input, notify: {
              ...notify,
              desktop: notify?.desktop ?? (supported?.supportsScheduleDesktopNotification !== false),
              feishu: notify?.feishu ?? false,
            } }, ...args.slice(1)];
          }
          if (input?.prTrigger !== undefined && !supported?.supportsSchedulePrTrigger) {
            return { ok: false, code: 'REMOTE_UNSUPPORTED', message: '目标电脑需要更新才能设置 PR 触发条件' };
          }
          if (needsWebhook && supported?.supportsScheduleWebhookTrigger !== true) {
            return { ok: false, code: 'REMOTE_UNSUPPORTED', message: '目标电脑的版本不支持 Webhook 触发，请先更新目标电脑' };
          }
          if (pluginEvents && supported?.supportsSchedulePluginEventTrigger !== true) {
            return { ok: false, code: 'REMOTE_UNSUPPORTED', message: '目标电脑的版本不支持插件事件触发，请先更新目标电脑' };
          }
          if (needsWebhookMaxRuns && supported?.supportsScheduleWebhookMaxRuns !== true) {
            return { ok: false, code: 'REMOTE_UNSUPPORTED', message: '目标电脑的版本不支持事件触发次数上限，请先更新目标电脑' };
          }
          if (needsModelGroup && supported?.supportsScheduleModelGroup !== true) {
            return { ok: false, code: 'REMOTE_UNSUPPORTED', message: '目标电脑的版本不支持自动化选择模型组，请先更新目标电脑' };
          }
          if (needsModelSelection && supported?.supportsScheduleModelSelection !== true) {
            return { ok: false, code: 'REMOTE_UNSUPPORTED', message: '目标电脑的版本不支持自动化完整模型选择，请先更新目标电脑' };
          }
          if (needsLocationSelection && !supported?.supportsScheduleAgentDeviceSelection
            && !(selectsLocalModel && supported?.supportsScheduleLocalModelSelection === true)) {
            return { ok: false, code: 'REMOTE_UNSUPPORTED', message: '目标电脑的版本不支持自动化选择远程或分享供应商，请先更新目标电脑' };
          }
        }
        if (needsWebhook && input?.webhookTrigger !== null && !pluginEvents) {
          const receiver = await deps.invoke(deviceId, 'maker:schedule:webhook-receiver', [], { preSend: assertCurrent });
          assertCurrent();
          if (!receiver.ok) return failure(receiver.error.code, receiver.error.message, deps.translate);
          if (receiver.result !== 'cloud' && receiver.result !== 'local') {
            return { ok: false, code: 'INVALID_PARAMS', message: receiver.result === 'signed-out'
              ? '目标电脑需要登录 Cindy 账号才能配置 Webhook' : '目标电脑没有可用的 Webhook 接收服务' };
          }
        }
        operationStarted = true;
        response = await deps.invoke(deviceId, CHANNELS[op], invokeArgs, { preSend: assertCurrent });
        if (op === 'get') {
          assertCurrent();
          let schedule = response.ok ? response.result : null;
          if (schedule && typeof schedule === 'object' && !Array.isArray(schedule)
            && 'webhookTrigger' in schedule && schedule.webhookTrigger) {
            const status = await deps.invoke(deviceId, 'maker:schedule:webhook-status', [args[0]], { preSend: assertCurrent });
            assertCurrent();
            response = status.ok
              ? { ok: true, result: status.result ? { ...schedule, webhookStatus: status.result } : schedule }
              : status;
            schedule = response.ok ? response.result : null;
          }
          if (schedule && typeof schedule === 'object' && !Array.isArray(schedule)
            && 'targetSessionId' in schedule && schedule.targetSessionId) {
            const runtime = await deps.invoke(deviceId, 'maker:schedule:get-runtime-state', [], { preSend: assertCurrent });
            assertCurrent();
            const snapshot = runtime.ok ? runtime.result as { deferredSchedules?: Array<{
              scheduleId: string; count: number; firstAt: number; lastReason?: string;
            }> } | null : null;
            const deferred = Array.isArray(snapshot?.deferredSchedules)
              ? snapshot.deferredSchedules.find(item => item?.scheduleId === args[0]
                && Number.isFinite(item.count) && item.count > 0 && Number.isFinite(item.firstAt))
              : undefined;
            if (deferred && response.ok) {
              response = { ok: true, result: { ...schedule, deferral: {
                count: deferred.count, firstAt: deferred.firstAt,
                ...(deferred.lastReason ? { lastReason: deferred.lastReason } : {}),
              } } };
            }
          }
        }
      } catch (error) {
        if (error instanceof DeviceLinkError) {
          if (
            error.inFlight
            && ((operationStarted && WRITE_OPS.has(op))
              || (error.code !== 'INVOKE_TIMEOUT' && error.code !== 'ACCESS_REVOKED' && error.code !== 'REMOTE_DISABLED'))
          ) {
            return operationStarted ? unknownOutcome(op) : unknownOutcome('get');
          }
          return failure(error.code, error.message, deps.translate);
        }
        const message = error instanceof Error ? error.message : '';
        if (/\[DEVICE_LINK_CONTROL_DISABLED]/.test(message))
          return failure('REMOTE_DISABLED', message, deps.translate);
        const classified = failure('IPC_ERROR', message, deps.translate);
        return classified.code === 'INTERNAL'
          ? { ok: false, code: 'REMOTE_UNAVAILABLE', message: '暂时无法连接目标电脑' }
          : classified;
      }
      try {
        assertCurrent();
      } catch {
        return unknownOutcome(op);
      }
      if (!response.ok) {
        if (
          response.error.code === 'IPC_ERROR' &&
          (response.error.message.includes(POST_HANDLER_REJECTION) ||
            (WRITE_OPS.has(op) && !isRejectedBeforeWrite(response.error.message)))
        ) {
          return unknownOutcome(op);
        }
        return failure(response.error.code, response.error.message, deps.translate);
      }
      if (op === 'list' || op === 'list-runs') {
        if (!Array.isArray(response.result)) {
          return {
            ok: false,
            code: 'REMOTE_INVALID_RESPONSE',
            message: '目标电脑返回了无法识别的结果',
          };
        }
      }
      return { ok: true, data: response.result ?? null };
    },
  };
}
