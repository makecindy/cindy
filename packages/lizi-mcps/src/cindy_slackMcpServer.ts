import { promises as fs } from 'node:fs';
import path from 'node:path';

import { isStrictBase64Chars } from '@cindy/maker-shared';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { attachmentCatalog, COMPLETE, CONSENT, RESERVE, SEND, STOP_FILE_SEND, slackFileAction, UploadError } from './slackFileUpload.js';
import { jsonObjectArg } from './json-object-arg.js';
import { withAccountDataAccess } from './account-data-access.js';
import { fitInlineImages } from './shared/inlineImages.js';
import { PathBoundaryError, resolvePathInsideRoot } from './shared/assertInsidePath.js';
import type { CompressInlineImageFn, SlackHookMcpDeps, SlackToolBridgeLike } from './types.js';

import descStatus from './prompts/cindy_slack/tools/slack_status.md?raw';
import descListTools from './prompts/cindy_slack/tools/slack_list_tools.md?raw';
import descCallTool from './prompts/cindy_slack/tools/slack_call_tool.md?raw';

const RESULT_MAX_CHARS = 50_000;

interface SlackToolResult {
  [key: string]: unknown;
  content: Array<
    { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
  >;
  isError?: true;
}

function jsonResult(payload: unknown, isError = false): SlackToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true as const } : {}),
  };
}

const CODE_HINTS: Record<string, string> = {
  NOT_BOUND: '请让用户到 设置 → Slack 打开开关完成绑定后重试',
  NO_USER_TOKEN: '请让用户到 设置 → Slack 关闭再打开开关, 重新完成一次授权(旧版绑定没有工具权限)',
  TOKEN_EXPIRED: '请让用户到 设置 → Slack 关闭再打开开关, 重新完成一次授权',
  HOOK_NOT_CONNECTED: 'Slack 连接暂时不在线, 稍后重试; 持续失败请让用户检查 设置 → Slack 与网络',
  SERVER_TOO_OLD: '服务端暂不支持 Slack 工具, 请让用户联系管理员升级 slack-hook-server',
  RATE_LIMITED: 'Slack 侧限流, 等待片刻再重试',
  BUSY: '并发请求过多, 排队稍后重试',
  TIMEOUT: '请求超时, 可稍后重试; 大范围搜索可缩小查询范围',
  AMBIGUOUS_TEAM:
    '本设备绑定了多个 Slack workspace, 必须用 team_id 指明以哪个 workspace 身份执行 —— 先调 slack_status 查看 bindings 列表再重试',
};

function errorResult(code: string, message: string, hint = CODE_HINTS[code]): SlackToolResult {
  return jsonResult(
    {
      ok: false,
      errorCode: code,
      message,
      ...(hint ? { hint } : {}),
    },
    true,
  );
}

function requireBridge(deps: SlackHookMcpDeps): SlackToolBridgeLike | { err: SlackToolResult } {
  const bridge = deps.getBridge();
  if (bridge === null) {
    return { err: errorResult('NOT_BOUND', 'Slack 通道未初始化(hook-control 未就绪)') };
  }
  return bridge;
}

async function deliver(
  data: unknown,
  outFile: string | undefined,
  workingDir: string | undefined,
  assertCurrent: () => Promise<void>,
  compressInlineImage?: CompressInlineImageFn,
): Promise<SlackToolResult> {
  if (
    outFile === undefined &&
    data &&
    typeof data === 'object' &&
    'content' in data &&
    Array.isArray(data.content)
  ) {
    const imageBlocks = data.content.filter((block: { type?: string } | null) => block?.type === 'image');
    const validImages = imageBlocks.filter(
      (block: unknown): block is { type: 'image'; data: string; mimeType: string } => {
        if (!block || typeof block !== 'object') return false;
        const image = block as Record<string, unknown>;
        return (
          image.type === 'image' &&
          typeof image.data === 'string' &&
          image.data.length > 0 &&
          image.data.length <= 7 * 1024 * 1024 &&
          isStrictBase64Chars(image.data, { allowEmpty: true }) &&
          typeof image.mimeType === 'string' &&
          /^image\/(png|jpeg|gif|webp)$/.test(image.mimeType)
        );
      },
    );
    const fitted = await fitInlineImages(validImages.slice(0, 4), compressInlineImage);
    await assertCurrent();
    const omittedImages = {
      invalid: imageBlocks.length - validImages.length,
      countLimit: Math.max(0, validImages.length - 4),
      inlineBudget: fitted.omitted,
    };
    const imageReport = {
      imageCount: fitted.images.length,
      unavailable: imageBlocks.length - fitted.images.length,
      omittedImages,
    };
    if (fitted.images.length) {
      await assertCurrent();
      const metadata = {
        ...data,
        ...imageReport,
        content: data.content.filter((block: { type?: string }) => block?.type !== 'image'),
      };
      const summary = await deliver(metadata, undefined, workingDir, assertCurrent);
      await assertCurrent();
      return {
        ...summary,
        content: [
          ...summary.content,
          ...(imageReport.unavailable
            ? [{ type: 'text' as const, text: JSON.stringify(imageReport) }]
            : []),
          ...fitted.images.map(image => ({ type: 'image' as const, ...image })),
        ],
      };
    }
    if (imageBlocks.length) {
      await assertCurrent();
      return jsonResult({
        ok: false,
        errorCode: 'IMAGE_UNAVAILABLE',
        message: 'Slack 图片格式不支持或超过下载/内联大小限制。',
        ...imageReport,
      }, true);
    }
  }
  const text = JSON.stringify(data ?? null);
  if (outFile === undefined && text.length <= RESULT_MAX_CHARS) {
    return jsonResult({ ok: true, data });
  }
  let spillNote: string | null = null;
  if (workingDir !== undefined && workingDir.trim().length > 0) {
    try {
      const fileName = outFile ?? `slack-result-${Date.now().toString(36)}.json`;
      const abs = await resolvePathInsideRoot(workingDir, fileName);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      try { await assertCurrent(); }
      catch { return errorResult('CAPABILITY_NOT_AVAILABLE', 'Account data is unavailable for this task.'); }
      await fs.writeFile(abs, text, 'utf-8');
      return jsonResult({
        ok: true,
        saved_to: path.relative(workingDir, abs) || fileName,
        bytes: Buffer.byteLength(text, 'utf-8'),
        hint: '完整结果已写入会话工作目录的该相对路径, 用文件工具读取或交给脚本处理',
      });
    } catch (err) {
      if (outFile !== undefined && err instanceof PathBoundaryError) {
        return errorResult('PATH_NOT_ALLOWED', err.message);
      }
      spillNote = `落盘未成功(${err instanceof Error ? err.message : String(err)})`;
    }
  } else {
    spillNote = '当前会话无工作目录, 无法落盘';
  }
  if (text.length <= RESULT_MAX_CHARS) {
    return jsonResult({ ok: true, data, note: spillNote });
  }
  return jsonResult({
    ok: true,
    truncated: true,
    hint: `${spillNote}; 响应过大已截断 —— 缩小查询范围(减小 limit / 收窄条件)或分页读取`,
    preview: text.slice(0, RESULT_MAX_CHARS),
  });
}

export function createSlackMcpGatewayServer(deps: SlackHookMcpDeps): McpServer {
  const server = new McpServer({ name: 'cindy_slack', version: '1.0.0' });

  const sends = new Map<string, Promise<SlackToolResult>>();

  const TEAM_ID_DESC =
    '可选: 以哪个 Slack workspace 的绑定身份执行(bindings 列表见 slack_status)。设备绑定了多个 workspace 时必须传, 否则 server 拒绝猜测(AMBIGUOUS_TEAM); 只绑一个时可省略';

  server.tool('slack_status', descStatus.trim(), {}, async () => withAccountDataAccess(deps.withAccountDataAccess, deps.getSessionContext?.().sessionId, async () => {
    const bridge = requireBridge(deps);
    if ('err' in bridge) return bridge.err;
    const local = bridge.availability();
    if (!local.connected || !local.bound || !local.serverSupportsTools) {
      return jsonResult({
        ok: true,
        connected: local.connected,
        bound: local.bound,
        serverSupportsTools: local.serverSupportsTools,
        ...(local.multiTeam === true ? { multiTeam: true, bindings: local.bindings ?? [] } : {}),
        hint: !local.bound
          ? '未绑定 Slack: 请让用户到 设置 → Slack 打开开关完成绑定'
          : !local.connected
            ? 'Slack 连接不在线'
            : '服务端暂不支持 Slack 工具(版本过旧)',
      });
    }
    const r = await bridge.callTool('status');
    if (!r.ok) return errorResult(r.error.code, r.error.message);
    return jsonResult({ ok: true, connected: true, ...(r.result as object) });
  }));

  server.tool(
    'slack_list_tools',
    descListTools.trim(),
    {
      team_id: z.string().optional().describe(TEAM_ID_DESC),
      out_file: z
        .string()
        .optional()
        .describe('可选: 把完整清单 JSON 写进会话工作目录的该相对路径, 只返回文件路径'),
    },
    async ({ team_id, out_file }) => withAccountDataAccess(deps.withAccountDataAccess, deps.getSessionContext?.().sessionId, async assertCurrent => {
      const bridge = requireBridge(deps);
      if ('err' in bridge) return bridge.err;
      const r = await bridge.callTool('listTools', undefined, team_id ?? null);
      await assertCurrent();
      if (!r.ok) return errorResult(r.error.code, r.error.message);
      return deliver(attachmentCatalog(r.result), out_file, deps.workingDir, assertCurrent, deps.compressInlineImage);
    }),
  );

  server.tool(
    'slack_call_tool',
    descCallTool.trim(),
    {
      name: z.string().min(1).describe('工具名(slack_list_tools 可查)'),
      args: jsonObjectArg('工具参数(按该工具的 inputSchema 传 JSON 对象; 无参可省略; 与 arguments 同时提供时优先使用 args)'),
      arguments: jsonObjectArg('兼容旧调用的工具参数别名; 新调用使用 args'),
      team_id: z.string().optional().describe(TEAM_ID_DESC),
      out_file: z
        .string()
        .optional()
        .describe(
          '可选: 把完整结果 JSON 写进会话工作目录的该相对路径(如 tmp/slack-result.json), 只返回文件路径 —— 结果大、要交给脚本处理时用。结果超 50KB 时即使不传也会自动落盘返回路径',
        ),
    },
    async ({ name, args, arguments: legacyArguments, team_id, out_file }, extra) => withAccountDataAccess(deps.withAccountDataAccess, deps.getSessionContext?.().sessionId, async assertCurrent => {
      const bridge = requireBridge(deps);
      if ('err' in bridge) return name === SEND ? errorResult('NOT_BOUND', 'Slack is unavailable.', STOP_FILE_SEND) : bridge.err;
      const toolArgs = args ?? legacyArguments;
      if (name === RESERVE || name === COMPLETE) return errorResult('USE_FILE_TOOL', 'Use cindy_send_file to send the original bytes to the chosen conversation.');
      if (name === SEND || name === CONSENT) {
        const context = deps.getSessionContext?.();
        const id = context?.sessionId;
        const lease = context && deps.captureFileAction?.(context);
        if (!context || !id || !lease?.current()) return errorResult('SESSION_UNAVAILABLE', 'This task cannot use Slack file access.', name === SEND ? STOP_FILE_SEND : undefined);
        const run = async () => {
          try {
            const result = await slackFileAction({ name, args: toolArgs ?? {}, teamId: team_id, context, bridge, signal: extra.signal, remoteFile: deps.remoteFile, outboundFetch: deps.outboundFetch, taskCurrent: lease.current, journal: lease.journal,
              assertCurrent: async () => {
                await assertCurrent();
                if (!lease.current() || deps.getBridge() !== bridge) throw new UploadError('SESSION_CHANGED');
              },
            });
            return jsonResult({ ok: true, data: result });
          } catch (e) {
            const code = e instanceof UploadError ? e.message : 'UPLOAD_INTERRUPTED';
            return errorResult(code, code === 'SHARE_RESULT_UNKNOWN'
              ? 'Slack may already have shared the file. Tell the user that delivery is unconfirmed.'
              : name === CONSENT ? 'Slack file authorization did not complete.' : 'The file send did not complete.',
              name === SEND ? STOP_FILE_SEND : undefined);
          }
        };
        if (name === CONSENT) return run();
        const key = JSON.stringify([id, lease.key, team_id, toolArgs?.file_path, toolArgs?.channel_id, toolArgs?.thread_ts, toolArgs?.initial_comment]);
        const existing = sends.get(key);
        if (existing) return existing;
        const result = run().finally(() => sends.delete(key));
        sends.set(key, result);
        return result;
      }
      const r = await bridge.callTool('callTool', { name, ...(toolArgs !== undefined ? { arguments: toolArgs } : {}) }, team_id ?? null);
      await assertCurrent();
      if (!r.ok) return errorResult(r.error.code, r.error.message);
      return deliver(r.result, out_file, deps.workingDir, assertCurrent, deps.compressInlineImage);
    }, name === SEND ? STOP_FILE_SEND : undefined),
  );

  return server;
}
