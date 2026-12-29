import { z } from 'zod';

import type { LiziMcpSessionContext } from '../types.js';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { errorPayload, okPayload } from './_payload.js';

export interface HostDiagnosticsLogArgs {
  device?: string;
  date?: string;
  lines?: number;
  query?: string;
  scope?: string;
  level?: 'debug' | 'info' | 'warn' | 'error';
}

export interface HostDiagnosticsToolCallbacks {
  crossDeviceAvailable?: boolean;
  getPluginRuntimeStatus(
    args: { device?: string; pluginId?: string },
    context: LiziMcpSessionContext,
  ): Promise<Record<string, unknown>>;
  readHostLogs(
    args: HostDiagnosticsLogArgs,
    context: LiziMcpSessionContext,
  ): Promise<Record<string, unknown>>;
}

function forwardResult(result: Record<string, unknown>): ReturnType<typeof okPayload> {
  if (result.ok === false) {
    const code = typeof result.errorCode === 'string' ? result.errorCode : 'DIAGNOSTICS_FAILED';
    const message = typeof result.message === 'string' ? result.message : '诊断读取失败。';
    const { ok: _ok, errorCode: _ec, message: _msg, ...rest } = result;
    return errorPayload(code, message, Object.keys(rest).length > 0 ? rest : undefined);
  }
  const { ok: _ok, ...data } = result;
  return okPayload(data);
}

export function registerHostDiagnosticsTools(
  registry: XdtHelperToolRegistry,
  callbacks: HostDiagnosticsToolCallbacks,
  current: () => LiziMcpSessionContext,
): void {
  const crossDevice = callbacks.crossDeviceAvailable !== false;
  const localOnly = '仅支持本机；当前宿主尚不支持作为发起端跨电脑查询诊断（其它电脑在线也一样）；重连或升级其它电脑均无效。';
  const deviceDescription = crossDevice
    ? '目标电脑 deviceId（取自 list_machines）；省略或传 "local" 查本机。'
    : '省略或传 "local" 查本机；当前宿主尚不支持作为发起端跨电脑查询诊断。';
  registry.register({
    name: 'get_plugin_runtime_status',
    category: 'cindy',
    description:
      '只读查看宿主的插件运行态与主日志位置（含启用/批准状态、页面态、Node worker、执行引擎进程数、harnessSpawnBlocked 启动闸状态、logDir 与 currentMainLogPath）。' +
      (crossDevice
        ? '默认查本机（返回 scope="local"）；传 device=<deviceId>（取自 list_machines）可查同账号已授权在线电脑（返回 scope="remote"）。'
        : localOnly) +
      '绝不返回凭证或环境变量。',
    inputShape: {
      device: z
        .string()
        .min(1)
        .max(128)
        .optional()
        .describe(deviceDescription),
      plugin_id: z
        .string()
        .min(1)
        .max(256)
        .optional()
        .describe('可选：按插件 id、实例键或名称片段筛选。'),
    },
    handler: async ({ device, plugin_id }) => {
      try {
        const res = await callbacks.getPluginRuntimeStatus(
          {
            ...(device ? { device } : {}),
            ...(plugin_id ? { pluginId: plugin_id } : {}),
          },
          current(),
        );
        return forwardResult(res);
      } catch (error) {
        return errorPayload(
          'CAPABILITY_NOT_AVAILABLE',
          error instanceof Error ? error.message : '当前执行环境无法读取宿主插件运行态。',
        );
      }
    },
  });

  registry.register({
    name: 'read_host_logs',
    category: 'cindy',
    description:
      '只读查看宿主脱敏后的主日志尾部（仅限 main-<YYYY-MM-DD>.log，绝不读取会话对话或原始调试日志，所有敏感字段与密钥均已脱敏，单次最多 200 条 / 32KB）。' +
      (crossDevice
        ? '默认查本机（返回 scope="local"）；传 device=<deviceId>（取自 list_machines）可跨电脑排查同账号在线电脑的故障（返回 scope="remote"）。'
        : localOnly),
    inputShape: {
      device: z
        .string()
        .min(1)
        .max(128)
        .optional()
        .describe(deviceDescription),
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, 'date 必须为 YYYY-MM-DD 格式')
        .optional()
        .describe('可选日期（YYYY-MM-DD）；省略时读取当天或最近一份主日志。'),
      lines: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe('返回条数上限（1–200，默认 80）。'),
      query: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe('可选关键词过滤（不区分大小写，匹配脱敏后的正文与 scope）。'),
      scope: z
        .string()
        .min(1)
        .max(100)
        .optional()
        .describe('可选日志 scope 前缀过滤（如 cindy-brain、remote-agent、device-link）。'),
      level: z
        .enum(['debug', 'info', 'warn', 'error'])
        .optional()
        .describe('可选最低等级过滤（debug / info / warn / error）。'),
    },
    handler: async ({ device, date, lines, query, scope, level }) => {
      try {
        const res = await callbacks.readHostLogs(
          {
            ...(device ? { device } : {}),
            ...(date ? { date } : {}),
            ...(lines !== undefined ? { lines } : {}),
            ...(query ? { query } : {}),
            ...(scope ? { scope } : {}),
            ...(level ? { level } : {}),
          },
          current(),
        );
        return forwardResult(res);
      } catch (error) {
        return errorPayload(
          'CAPABILITY_NOT_AVAILABLE',
          error instanceof Error ? error.message : '当前执行环境无法读取宿主日志。',
        );
      }
    },
  });
}
