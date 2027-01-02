import { z } from 'zod';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { LiziMcpSessionContext } from '../types.js';
import { errorPayload, okPayload } from './_payload.js';

export interface AppActionsCallbacks {
  call(input: { callerSessionId?: string; sessionInstanceId?: string; operation: 'list' | 'run';
    query?: string; action?: string; args?: Record<string, unknown> }, signal?: AbortSignal): Promise<Record<string, unknown>>;
}

export function registerAppActionTools(registry: XdtHelperToolRegistry,
  callbacks: AppActionsCallbacks, context: () => LiziMcpSessionContext): void {
  const invoke = async (input: { operation: 'list' | 'run'; query?: string; action?: string; args?: Record<string, unknown> }, signal?: AbortSignal) => {
    const caller = context();
    if (!caller.sessionId || caller.hostCaller || caller.remoteHostId)
      return errorPayload('CAPABILITY_NOT_AVAILABLE', '请在目标电脑上的本机任务中操作 Cindy。手机可以继续使用该任务。');
    try {
      signal?.throwIfAborted();
      const request = { callerSessionId: caller.sessionId, sessionInstanceId: caller.sessionInstanceId, ...input };
      const result = await (signal ? callbacks.call(request, signal) : callbacks.call(request));
      return result.ok === false
        ? errorPayload(String(result.errorCode ?? 'APP_ACTION_FAILED'), String(result.message ?? '操作没有完成。'), result)
        : okPayload(result);
    } catch {
      return errorPayload('APP_ACTION_FAILED', '操作没有确认完成；请先读取当前状态，不要假定已经生效，也不要直接重试。');
    }
  };
  registry.register({ name: 'list_app_actions', category: 'settings',
    description: '查找可以直接替用户完成的 Cindy 界面操作：设置页、群、插件、Skill、设备、存储、语音、账号等。返回操作名、用途和是否需要用户确认；匹配较少时附参数格式。设置开关类先看 list_app_settings，没有再查这里；都没有时才引导用户自己点。',
    inputShape: { query: z.string().max(200).optional().describe('操作名或关键词，空格分隔表示同时包含；省略列出全部。') },
    handler: (input, signal) => invoke({ operation: 'list', ...input }, signal) });
  registry.register({ name: 'run_app_action', category: 'settings',
    description: '按用户要求执行 list_app_actions 返回的操作，效果与用户在界面上点击相同。涉及开放访问、删除、花钱或账号的操作会由 Cindy 向用户显示确认卡，用户同意才执行；不要代替用户确认。先读取现状再修改，执行后按返回结果说明，结果未知时先重新读取。',
    inputShape: { action: z.string().min(1).max(100), args: z.record(z.string(), z.unknown()).optional() },
    handler: (input, signal) => invoke({ operation: 'run', ...input }, signal) });
}
