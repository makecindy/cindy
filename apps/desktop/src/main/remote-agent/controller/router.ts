import { ATTACHMENT_PRESERVATION_PATH, type createAttachmentPreservationReceiver } from '../attachmentPreservation.js';
/**
 * 远程 Agent 反向 HTTP 请求的本机路由(控制端)。
 *
 * 对方电脑上的 Agent 经它本机隧道发来的 HTTP 请求在这里落地：
 *  - `/exec/<op>`：执行器原始操作(Pi 的工具后端)，JSON 进 JSON 出；
 *  - `/mcp/cindy_exec`：Claude Code 风格文件与命令工具(MCP)；
 *  - `/mcp/<name>`：本机 Cindy 工具(MCP)，转发到本机 MCP 桥，身份固定为本任务(对方给的
 *    查询参数一律丢弃，不能借它冒用别的任务)。
 * 其余路径一律 404。
 */
import { fileURLToPath } from 'node:url';
import type { RemoteAgentReply } from '@cindy/device-link';

import { CINDY_EXEC_MCP_SERVER, handleExecMcpRequest } from '../executor/ccMcp';
import { ExecutorRequestError, type RemoteExecutor } from '../executor/executor';
import { resolveExecutorShell } from '../executor/shell';
import { pathTextContext } from '../executor/workspace';
import { localText } from './eventProjection';

/** 本任务可用的一个本机 MCP 服务：完整地址(已带本任务身份)与要附加的请求头。 */
export interface LocalMcpTarget {
  url: string;
  headers: Record<string, string>;
  /** 仅本机 MCP 桥可预备握手，它的会话由任务生命周期回收。 */
  localBridge?: true;
}

export const CODEX_RESOLVE_SKILL_PATH = '/codex/resolve-skill';

export interface ReverseHttpRouterDeps {
  attachments?: Pick<ReturnType<typeof createAttachmentPreservationReceiver>, 'handle'>;
  /** The caller granted its own tools only, not access to native file/shell tools. */
  hostToolsOnly?: boolean;
  executor: RemoteExecutor;
  /** 本任务可用的本机 MCP 服务，按名字查。 */
  mcpTarget(name: string): LocalMcpTarget | undefined;
  /** Codex 显式 `/skill` 实时解析（控制端）：返回任务电脑最新项目/个人/托管 Skill 的虚拟路径与完整扫描标记。 */
  resolveCodexSkill?(
    name: string,
    signal?: AbortSignal,
  ): Promise<{ skill: { name: string; path: string; defaultPrompt?: string } | null; complete: boolean }>;
  fetch?: typeof fetch;
}

const FORWARD_REQUEST_HEADERS = new Set(['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']);
const FORWARD_RESPONSE_HEADERS = new Set(['content-type', 'mcp-session-id', 'mcp-protocol-version']);

/** 本机工具已有的路径参数；兼容 MCP snake_case 与宿主 camelCase。 */
const PATH_ARGUMENTS = new Set([
  'path', 'paths', 'filepath', 'filepaths', 'directory', 'directories', 'dir', 'dirs',
  'workingdir', 'workdir', 'cwd', 'root', 'libraryroot', 'sourcepath', 'destinationpath',
  'savedir', 'outpath', 'htmlpath', 'imagepath', 'iconsource', 'attachments', 'extradirs', 'writabledirs',
  'debugimageout',
]);

/** 只还原明确的正文参数；标识、凭证及其它不透明业务字符串保持原样。 */
const TEXT_ARGUMENTS = new Set(['message', 'commitmessage', 'body', 'content', 'text', 'description']);
const ENCODED_TEXT_ARGUMENTS = new Set(['message', 'body', 'content', 'text']);

function isTextEncoding(encoding: unknown): boolean {
  return encoding === undefined || (typeof encoding === 'string' && /^(?:text|utf-?8)$/i.test(encoding));
}

/** 序列化正文没有载荷 schema；内层存在非文本数据时保留整段，不能让 JSON 解码绕过保护。 */
function hasNonTextContent(value: unknown): boolean {
  if (typeof value === 'string') {
    if (value.includes('\0')) return true;
    if (/^\s*[{["]/.test(value)) {
      try { return hasNonTextContent(JSON.parse(value)); } catch { /* 普通正文继续检查逐行 JSON。 */ }
    }
    return value.includes('\n') && value.split('\n').some(hasNonTextContent);
  }
  if (Array.isArray(value)) return value.some(hasNonTextContent);
  if (!value || typeof value !== 'object') return false;
  return !isTextEncoding((value as Record<string, unknown>).encoding) || Object.values(value).some(hasNonTextContent);
}

/**
 * 交给另一个任务读取并执行的正文：协同的派活与回报、任务之间的消息。远程 Agent 写下的是它自己
 * 虚拟工作区里的路径，接收方（哪怕也是远程 Agent）有自己的一套虚拟路径，原样转交对方读不到
 * （2026-11-10 现场：Lead 给五个 Worker 的任务说明路径全部读不到）。与 prompt 同理，入站时
 * 还原成本机路径，接收方出站时再按它自己的工作区投影。只认下列服务的这几个字段，
 * 插件正文另走 TEXT_ARGUMENTS 的文本保真与编码判据。
 */
const HANDOFF_TEXT_ARGUMENTS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['cindy_orca', new Set(['message', 'initial_task'])],
  ['orca_worker_bridge', new Set(['message'])],
  ['cindy_helper', new Set(['message'])],
]);

function json(status: number, value: unknown): Extract<RemoteAgentReply, { type: 'http' }> {
  return {
    type: 'http',
    status,
    headers: [['content-type', 'application/json']],
    body: Buffer.from(JSON.stringify(value)).toString('base64'),
  };
}

function errorStatus(code: string): number {
  switch (code) {
    case 'INVALID':
      return 400;
    case 'EACCES':
    case 'EPERM':
      return 403;
    case 'ENOENT':
    case 'ENOTDIR':
      return 404;
    case 'UNSUPPORTED':
      return 501;
    case 'CLOSED':
      return 410;
    default:
      return 500;
  }
}

export function createReverseHttpRouter(deps: ReverseHttpRouterDeps) {
  const doFetch = deps.fetch ?? fetch;
  const workspace = deps.executor.workspace;

  const mapArguments = (value: unknown, handoffText: ReadonlySet<string> | undefined, key = '', textContent = true): unknown => {
    if (typeof value === 'string') {
      if (key === 'args') {
        try {
          const parsed = JSON.parse(value);
          if (parsed && typeof parsed === 'object') return JSON.stringify(mapArguments(parsed, handoffText, '', textContent));
        } catch { /* 普通字符串参数保持原样。 */ }
      }
      if (/^(?:cmd|command)$/.test(key)) return workspace.mapCommand(value, resolveExecutorShell().dialect);
      // 定时任务等的 prompt 由本机之后的任务执行，虚拟路径须换成本机路径；读回时 projectResult 再投影(#8728)。
      if (key === 'prompt' || handoffText?.has(key)) return workspace.mapTextFromAgent(value);
      const fieldContext = pathTextContext(key);
      if (fieldContext === 'ambiguous-path') return workspace.mapTextFromAgent(value, fieldContext);
      if (fieldContext === 'path' || PATH_ARGUMENTS.has(key.replace(/_/g, '').toLowerCase())) return workspace.mapAlias(value);
      if (textContent && TEXT_ARGUMENTS.has(key.replace(/_/g, '').toLowerCase()) && !hasNonTextContent(value)) {
        return localText(value, workspace);
      }
      return value;
    }
    if (Array.isArray(value)) return value.map((item) => mapArguments(item, handoffText, key, textContent));
    if (!value || typeof value !== 'object') return value;
    // 如 GitLab 文件写入：encoding 约束 content，不影响同级 commit_message 等正文。
    // 没有 content 的载荷仍认可 message/body/text 的显式编码；路径参数沿用原规则。
    const encoding = (value as Record<string, unknown>).encoding;
    const hasContent = Object.keys(value).some((name) => name.toLowerCase() === 'content');
    return Object.fromEntries(Object.entries(value).map(([name, item]) => {
      const field = name.toLowerCase();
      const encoded = hasContent ? field === 'content' : ENCODED_TEXT_ARGUMENTS.has(field);
      return [name, mapArguments(item, handoffText, name, textContent && (!encoded || isTextEncoding(encoding)))];
    }));
  };
  const projectResult = (value: unknown, key = ''): unknown => {
    if (typeof value === 'string') {
      if (value.startsWith('file://')) {
        try {
          const uri = new URL(value);
          const virtual = workspace.toAgentPath(fileURLToPath(uri));
          if (virtual !== fileURLToPath(uri)) {
            uri.host = '';
            uri.pathname = virtual.replace(/\\/g, '/');
            return uri.href;
          }
        } catch { /* 普通字符串或非本机 file URL，交给文本投影。 */ }
      }
      return workspace.mapTextForAgent(value, pathTextContext(key));
    }
    if (Array.isArray(value)) return value.map((item) => projectResult(item, key));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, projectResult(item, name)]));
  };

  async function forwardMcp(
    name: string,
    target: LocalMcpTarget,
    method: string,
    headers: Array<[string, string]>,
    body: Buffer | undefined,
    signal?: AbortSignal,
  ): Promise<RemoteAgentReply> {
    // 推送流(GET)对请求-响应式隧道没有意义，按协议回 405 让客户端不开推送流。
    if (method === 'GET') return { type: 'http', status: 405, headers: [['allow', 'POST, DELETE']] };
    const outgoing = new Headers(target.headers);
    for (const [name, value] of headers) {
      if (FORWARD_REQUEST_HEADERS.has(name.toLowerCase())) outgoing.set(name, value);
    }
    const response = await doFetch(target.url, {
      method,
      headers: outgoing,
      ...(body && method !== 'GET' && method !== 'HEAD' ? { body: new Uint8Array((() => {
        try {
          const message = JSON.parse(body.toString('utf8'));
          if (message.method === 'tools/call' && message.params?.arguments) {
            message.params.arguments = mapArguments(message.params.arguments, HANDOFF_TEXT_ARGUMENTS.get(name));
          }
          return Buffer.from(JSON.stringify(message));
        } catch { return body; }
      })()) } : {}),
      signal,
    });
    let data = Buffer.from(await response.arrayBuffer());
    if (response.headers.get('content-type')?.includes('application/json')) {
      try { data = Buffer.from(JSON.stringify(projectResult(JSON.parse(data.toString('utf8'))))); } catch { /* 非 JSON 原样透传。 */ }
    } else if (response.headers.get('content-type')?.includes('text/event-stream')) {
      data = Buffer.from(data.toString('utf8').split('\n').map((line) => {
        if (!line.startsWith('data:')) return line;
        try { return 'data: ' + JSON.stringify(projectResult(JSON.parse(line.slice(5).trim()))); } catch { return line; }
      }).join('\n'));
    }
    const replyHeaders: Array<[string, string]> = [];
    response.headers.forEach((value, name) => {
      if (FORWARD_RESPONSE_HEADERS.has(name.toLowerCase())) replyHeaders.push([name, value]);
    });
    return {
      type: 'http',
      status: response.status,
      headers: replyHeaders,
      ...(data.length ? { body: data.toString('base64') } : {}),
    };
  }

  return async function route(
    request: { method: string; path: string; headers: Array<[string, string]>; body?: string },
    signal?: AbortSignal,
  ): Promise<RemoteAgentReply> {
    const url = new URL(request.path, 'http://tunnel.invalid');
    if (deps.hostToolsOnly && (!/^\/mcp\/[A-Za-z0-9_-]{1,64}$/.test(url.pathname) || url.pathname === `/mcp/${CINDY_EXEC_MCP_SERVER}`)) {
      return json(403, { error: { code: 'EACCES', message: 'Only application tools are available in this session.' } });
    }
    const body = request.body ? Buffer.from(request.body, 'base64') : undefined;
    if (url.pathname === ATTACHMENT_PRESERVATION_PATH && deps.attachments) {
      if (request.method !== 'POST') return json(405, { error: 'POST only' });
      try { return json(200, await deps.attachments.handle(JSON.parse(body?.toString('utf8') ?? '{}'), signal)); }
      catch { return json(409, { error: 'Attachment preservation failed' }); }
    }
    if (url.pathname === CODEX_RESOLVE_SKILL_PATH && deps.resolveCodexSkill) {
      if (request.method !== 'POST') return json(405, { error: { code: 'INVALID', message: 'POST only' } });
      let parsed: unknown;
      try {
        parsed = JSON.parse(body?.toString('utf8') ?? '{}');
      } catch {
        return json(400, { error: { code: 'INVALID', message: 'invalid JSON body' } });
      }
      const name = parsed && typeof parsed === 'object' ? (parsed as { name?: unknown }).name : undefined;
      if (typeof name !== 'string' || !name.trim() || name.length > 256) {
        return json(400, { error: { code: 'INVALID', message: 'invalid skill name' } });
      }
      try {
        return json(200, await deps.resolveCodexSkill(name, signal));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return json(500, { error: { code: 'RESOLVE_SKILL_FAILED', message } });
      }
    }
    const execMatch = /^\/exec\/([a-z]+\.[a-z]+)$/.exec(url.pathname);
    if (execMatch) {
      if (request.method !== 'POST') return json(405, { error: { code: 'INVALID', message: 'POST only' } });
      let parsed: unknown;
      try {
        parsed = JSON.parse(body?.toString('utf8') ?? '{}');
      } catch {
        return json(400, { error: { code: 'INVALID', message: 'invalid JSON body' } });
      }
      try {
        return json(200, await deps.executor.handle(execMatch[1], parsed, signal));
      } catch (error) {
        const code = error instanceof ExecutorRequestError ? error.code : 'EXECUTOR_ERROR';
        const message = error instanceof Error ? error.message : String(error);
        return json(errorStatus(code), { error: { code, message } });
      }
    }
    const mcpMatch = /^\/mcp\/([A-Za-z0-9_-]{1,64})$/.exec(url.pathname);
    if (mcpMatch) {
      const name = mcpMatch[1];
      if (name === CINDY_EXEC_MCP_SERVER) {
        const response = await handleExecMcpRequest(deps.executor, request.method, body, signal);
        return {
          type: 'http',
          status: response.status,
          headers: response.headers,
          ...(response.body?.length ? { body: response.body.toString('base64') } : {}),
        };
      }
      const target = deps.mcpTarget(name);
      if (!target) return json(404, { error: { code: 'NOT_FOUND', message: `MCP server ${name} is not available for this task` } });
      return forwardMcp(name, target, request.method, request.headers, body, signal);
    }
    return json(404, { error: { code: 'NOT_FOUND', message: 'unknown path' } });
  };
}
