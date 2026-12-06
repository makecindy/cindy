import { DeviceLinkError, type InvokeResultPayload } from '@cindy/device-link';
import type { MobileAgentCapabilities } from '@cindy/maker-shared/agent-capabilities';
import { parseScheduleUnsupportedReason } from '@cindy/maker-shared/schedule-errors';
import type { SchedulerDevice, SchedulerRemoteDeps, SchedulerRemoteOp } from '@cindy/mcps';
import { classifyRemoteHistoryError } from './remoteChatHistory.js';
import { scheduleRefusalLabel } from './scheduleRefusalLabelsCore.js';

/**
 * cindy_scheduler 的跨电脑 adapter。复用用户在远程控制里操作定时任务的同一组
 * `maker:schedule:*` channel 与授权（同账号、对方在线且已开启远程控制），不新增 wire。
 * 建链与连接恢复沿用 remoteInvoke 的既有策略（与目标电脑没有链路时会先建链）；本层不另加
 * 重试或缓存，单次请求失败只影响这一次调用。
 */
const CHANNELS: Record<SchedulerRemoteOp, string> = {
  list: 'maker:schedule:list',
  get: 'maker:schedule:get',
  'list-runs': 'maker:schedule:list-runs',
  'delete-run': 'maker:schedule:delete-run',
  'mark-run-read': 'maker:schedule:mark-run-read',
  create: 'maker:schedule:create',
  update: 'maker:schedule:update',
  pause: 'maker:schedule:pause',
  resume: 'maker:schedule:resume',
  delete: 'maker:schedule:delete',
  'run-now': 'maker:schedule:run-now',
  'webhook-restore': 'maker:schedule:webhook-restore',
};

/** 远程失败说明。只陈述事实；旧版本对方不认识的请求明确说不支持。 */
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
  'delete-run',
  'mark-run-read',
  'run-now',
  'webhook-restore',
]);

/**
 * 被控端 dispatch 在 handler **完成之后**还会复核可见性与账号 owner，失败时抛这句
 * （apps/desktop/src/main/device-link/dispatch.ts）。定时任务 handler 自己的「不存在」是
 * `Schedule not found: <id>`，两者文案不同，可以据此区分「没执行」与「执行后回执被拦」。
 */
const POST_HANDLER_REJECTION = '[NOT_FOUND] Session does not exist';

/**
 * 被控端 `maker:schedule:*` 入口在写入之前就会拒绝的错误（apps/desktop/src/main/maker-ipc/schedule.ts）：
 * 参数校验、定时任务不存在、scheduler 尚未就绪。其余 IPC 错误（含 INTERNAL、未编码的错误）
 * 可能发生在写入之后，写操作一律按结果未知处理。
 */
function isRejectedBeforeWrite(message: string): boolean {
  return (
    /\[INVALID_PARAMS]/.test(message) ||
    /\[NOT_FOUND]/.test(message) ||
    /\[INTERNAL] scheduler not ready:/.test(message)
  );
}

/** 请求已发出但拿不到可信结果：写操作不能说没执行，读操作只是这次没读到。 */
function unknownOutcome(op: SchedulerRemoteOp): { ok: false; code: string; message: string } {
  return WRITE_OPS.has(op)
    ? { ok: false, code: 'REMOTE_RESULT_UNKNOWN', message: MESSAGES.REMOTE_RESULT_UNKNOWN }
    : { ok: false, code: 'REMOTE_UNAVAILABLE', message: '暂时无法取得目标电脑的结果' };
}

function failure(code: string, message: string, translate?: (key: string) => string): { ok: false; code: string; message: string } {
  const classified = classifyRemoteHistoryError(code, message);
  // Scheduler 工具沿用 IPC 层的 INVALID_PARAMS 命名。
  const errorCode =
    classified.errorCode === 'INVALID_ARGS' ? 'INVALID_PARAMS' : classified.errorCode;
  const reason = errorCode === 'INVALID_PARAMS' ? parseScheduleUnsupportedReason(classified.message) : undefined;
  return { ok: false, code: errorCode, message: reason
    ? scheduleRefusalLabel(reason, translate)
    : MESSAGES[errorCode] ?? classified.message };
}

export function createSchedulerRemoteDeps(deps: {
  listDevices(): Promise<SchedulerDevice[]>;
  captureAccess(): () => void;
  /** Plugin approval must remain current after connection setup, at the wire boundary. */
  captureInvocationGuard?(): (() => void) | undefined;
  /** Main-process i18n; omitted by existing unit fixtures. */
  translate?(key: string): string;
  invoke(
    deviceId: string,
    channel: string,
    args: unknown[],
    options?: { preSend?: () => void },
  ): Promise<InvokeResultPayload>;
}): SchedulerRemoteDeps {
  return {
    listDevices: deps.listDevices,
    async invoke(deviceId, op, args) {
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
        // Plugin events are handed over on the target computer itself: no account or receiver needed there.
        const pluginEvents = (input?.webhookTrigger as { source?: { preset?: unknown } } | null | undefined)?.source?.preset === 'plugin';
        // 设 maxRuns 要对方能存：旧端 normalizeWebhookTrigger 会静默丢掉未知字段，导致熔断上限失效。清除(null)不需要。
        const webhookMaxRuns = (input?.webhookTrigger as { maxRuns?: unknown } | null | undefined)?.maxRuns;
        const needsWebhookMaxRuns = webhookMaxRuns !== undefined && webhookMaxRuns !== null;
        // 设模式要对方能存：旧端会丢掉未知字段后照样报成功，任务静默按具体模型运行。清除(null)不需要。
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
            // Missing capability on older Desktop keeps its existing default. Only
            // fill omitted values; the target must reject an explicit unsupported request.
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
            // Remote reads skip the local schedule_get callback, so enrich through
            // the target's existing read-only channel under the same owner snapshot.
            const status = await deps.invoke(deviceId, 'maker:schedule:webhook-status', [args[0]], { preSend: assertCurrent });
            assertCurrent();
            response = status.ok
              ? { ok: true, result: status.result ? { ...schedule, webhookStatus: status.result } : schedule }
              : status;
            schedule = response.ok ? response.result : null;
          }
          if (schedule && typeof schedule === 'object' && !Array.isArray(schedule)
            && 'targetSessionId' in schedule && schedule.targetSessionId) {
            // The target's existing runtime-state channel contains transient
            // deferrals; the persisted schedule returned above cannot contain them.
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
          // inFlight = 请求已发出、回执丢失。
          if (error.inFlight) return operationStarted ? unknownOutcome(op) : unknownOutcome('get');
          return failure(error.code, error.message, deps.translate);
        }
        const message = error instanceof Error ? error.message : '';
        if (/\[DEVICE_LINK_CONTROL_DISABLED]/.test(message))
          return failure('REMOTE_DISABLED', message, deps.translate);
        // 发送前的本机拒绝以 [CODE] 前缀抛出，与对端 IPC 错误共用同一解析。
        const classified = failure('IPC_ERROR', message, deps.translate);
        return classified.code === 'INTERNAL'
          ? { ok: false, code: 'REMOTE_UNAVAILABLE', message: '暂时无法连接目标电脑' }
          : classified;
      }
      try {
        assertCurrent();
      } catch {
        // 请求已发出、本机账号随后切换：回执属于上一个账号，不读取。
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
