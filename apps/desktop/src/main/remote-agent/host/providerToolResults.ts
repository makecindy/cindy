/**
 * 远程 Agent 提供端本机 `tool-results` 溢出文件读取拦截器(仅 Claude Code)。
 *
 * 背景：远程 Claude Code 进程运行在模型提供端(provider host)，而 `mcp__cindy_exec__*`
 * 默认转发到任务所在的执行端(controller)。当任意 MCP 工具(如 schedule_list / github)
 * 返回超长结果时，Claude Code CLI 会把完整输出落盘到提供端本机的
 * `<CLAUDE_CONFIG_DIR>/projects/<projectKey>/<sdkSessionId>/tool-results/<file>` 并提示
 * 模型用文件工具读取。若该 Read 请求照常转发到执行端，执行端磁盘没有这份文件，必然 ENOENT。
 *
 * 安全不变量：
 *  - 只拦截 `POST /mcp/cindy_exec` 的 JSON-RPC 2.0 `tools/call`；
 *  - 只读：仅支持 `Read`，绝不在提供端执行 `Write`/`Edit`/`NotebookEdit`/`Bash`；
 *  - 严格隔离到**本任务自己的影子目录**对应的 `<projectKey>/<sessionDir>/tool-results/`，
 *    并经 `fsp.realpath` 校验结果目录归属、文件位于该目录内且为普通文件，
 *    拒绝任何 `..` 越界、符号链接逃逸、其他任务目录或非普通文件；
 *  - 若 `Bash` 命令引用了本任务的提供端 `tool-results` 路径，绝不本机执行命令，只返回明确错误
 *    引导模型改用 `Read` 工具读取，避免执行端 ENOENT 空转；
 *  - 其余一切请求返回 `null`，原样经隧道转发给控制端。
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { parseClaudeToolResultPath, type ClaudeToolResultPathMatch } from '@cindy/maker-core';

import { ccRead, ReadStateTracker, textResult } from '../executor/files.js';
import type { TunnelHttpRequest, TunnelHttpResponse } from './tunnel.js';

export interface ProviderToolResultsInterceptorOptions {
  /** 本次运行在提供端上的影子工作目录(每个任务/控制端唯一)。 */
  shadowDir: string;
  /** 可选额外配置目录快照函数(含多账号订阅 profile 的 CLAUDE_CONFIG_DIR)。 */
  getClaudeConfigDirs?: () => readonly string[];
  /** 当前运行是否仍然合法且未关闭/未撤销。 */
  isAuthorized: () => boolean;
}

interface JsonRpcCall {
  id: string | number;
  name: string;
  args: Record<string, unknown>;
}

function jsonRpcResponse(id: string | number, result: unknown): TunnelHttpResponse {
  return {
    status: 200,
    headers: [['content-type', 'application/json']],
    body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result })),
  };
}

function parseSingleExecToolCall(request: TunnelHttpRequest): JsonRpcCall | null {
  if (request.method !== 'POST' || request.path.split('?')[0] !== '/mcp/cindy_exec') return null;
  if (!request.body || request.body.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(request.body.toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const msg = parsed as Record<string, unknown>;
  if (msg.jsonrpc !== '2.0' || msg.method !== 'tools/call') return null;
  if (typeof msg.id !== 'string' && typeof msg.id !== 'number') return null;
  const params = msg.params;
  if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
  const name = (params as Record<string, unknown>).name;
  if (typeof name !== 'string') return null;
  const rawArgs = (params as Record<string, unknown>).arguments;
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
    ? (rawArgs as Record<string, unknown>)
    : {};
  return { id: msg.id, name, args };
}

async function expandWithRealpaths(paths: readonly string[]): Promise<string[]> {
  const out = new Set<string>();
  for (const raw of paths) {
    if (!raw) continue;
    const resolved = path.resolve(raw);
    out.add(resolved);
    try {
      const real = await fsp.realpath(resolved);
      if (real) out.add(real);
    } catch {
      /* 路径尚未创建或不可解析时保留逻辑路径。 */
    }
  }
  return [...out];
}

function optionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** 从 shell 命令里抽出疑似引用了 `/tool-results/` 的绝对路径片段(仅用于给出 Read 引导提示)。 */
function extractCandidateToolResultPaths(command: string): string[] {
  if (!command.includes('tool-results')) return [];
  const matches = command.match(/(?:\/|[A-Za-z]:\\)[^\s'"`|&;()<>]+tool-results[/\\][^\s'"`|&;()<>]+/g);
  return matches ? [...new Set(matches)] : [];
}

function defaultClaudeConfigDir(): string {
  const envDir = process.env.CLAUDE_CONFIG_DIR?.trim();
  return envDir && path.isAbsolute(envDir) ? envDir : path.join(os.homedir(), '.claude');
}

export function createProviderToolResultsInterceptor(
  options: ProviderToolResultsInterceptorOptions,
): (request: TunnelHttpRequest) => Promise<TunnelHttpResponse | null> {
  const readState = new ReadStateTracker();

  async function matchPath(targetPath: string): Promise<ClaudeToolResultPathMatch | null> {
    const rawConfigDirs = [
      defaultClaudeConfigDir(),
      ...(options.getClaudeConfigDirs?.() ?? []),
    ];
    const [configDirs, shadowDirs] = await Promise.all([
      expandWithRealpaths(rawConfigDirs),
      expandWithRealpaths([options.shadowDir]),
    ]);
    return parseClaudeToolResultPath(targetPath, configDirs, shadowDirs);
  }

  return async (request: TunnelHttpRequest): Promise<TunnelHttpResponse | null> => {
    const call = parseSingleExecToolCall(request);
    if (!call) return null;
    if (call.name !== 'Read' && call.name !== 'Bash') return null;

    if (call.name === 'Bash') {
      const command = optionalString(call.args.command);
      if (!command) return null;
      const candidates = extractCandidateToolResultPaths(command);
      for (const candidate of candidates) {
        const matched = await matchPath(candidate);
        if (!matched) continue;
        if (!options.isAuthorized()) return null;
        return jsonRpcResponse(
          call.id,
          textResult(
            `Cannot read ${candidate} via Bash because this Claude Code tool-result spillover file lives on the remote model host, not on the workspace computer. Use the Read tool with file_path="${candidate}" (and optional offset/limit) to read it directly.`,
            true,
          ),
        );
      }
      return null;
    }

    // call.name === 'Read'
    const filePath = optionalString(call.args.file_path);
    if (!filePath) return null;
    const matched = await matchPath(filePath);
    if (!matched) return null;
    if (!options.isAuthorized()) return null;

    let realDir: string;
    let realFile: string;
    try {
      const realConfigDir = await fsp.realpath(matched.configDir);
      const expectedDir = path.join(realConfigDir, 'projects', matched.projectDirName, matched.sessionDirName, 'tool-results');
      realDir = await fsp.realpath(expectedDir);
      if (path.relative(expectedDir, realDir) !== '') {
        return jsonRpcResponse(
          call.id,
          textResult('Access denied: the tool-results directory resolves outside its expected project location.', true),
        );
      }
      realFile = await fsp.realpath(path.join(realDir, matched.relativeFile));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return jsonRpcResponse(
          call.id,
          textResult(`File not found on remote model host tool-results: ${filePath}`, true),
        );
      }
      return jsonRpcResponse(
        call.id,
        textResult(`Unable to read tool-result spillover file: ${(error as Error)?.message ?? String(error)}`, true),
      );
    }

    // 严格 realpath 边界校验：杜绝符号链接逃逸出 tool-results 目录。
    const rel = path.relative(realDir, realFile);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return jsonRpcResponse(
        call.id,
        textResult('Access denied: tool-result path resolves outside this session tool-results directory.', true),
      );
    }

    try {
      const stat = await fsp.stat(realFile);
      if (!stat.isFile()) {
        return jsonRpcResponse(
          call.id,
          textResult(`Cannot read non-file entry in tool-results: ${filePath}`, true),
        );
      }
    } catch (error) {
      return jsonRpcResponse(
        call.id,
        textResult(`Unable to stat tool-result spillover file: ${(error as Error)?.message ?? String(error)}`, true),
      );
    }

    if (!options.isAuthorized()) return null;

    try {
      const result = await ccRead(
        realFile,
        {
          file_path: realFile,
          offset: optionalFiniteNumber(call.args.offset),
          limit: optionalFiniteNumber(call.args.limit),
          pages: optionalString(call.args.pages),
        },
        readState,
        realDir,
        undefined,
        filePath,
      );
      return jsonRpcResponse(call.id, result);
    } catch (error) {
      return jsonRpcResponse(
        call.id,
        textResult((error as Error)?.message ?? String(error), true),
      );
    }
  };
}
