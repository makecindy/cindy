import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { parseClaudeToolResultPath, type ClaudeToolResultPathMatch } from '@cindy/maker-core';

import { ccRead, ReadStateTracker, textResult } from '../executor/files.js';
import { twinWorkspaceDir } from '../workspaceNames.js';
import type { TunnelHttpRequest, TunnelHttpResponse } from './tunnel.js';

export interface ProviderToolResultsInterceptorOptions {
  shadowDir: string;
  mirrorRoot?: string;
  getClaudeConfigDirs?: () => readonly string[];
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
    const { mirrorRoot } = options;
    const twinDirs = mirrorRoot
      ? shadowDirs.flatMap((dir) => twinWorkspaceDir(dir, path.resolve(dir, path.relative(options.shadowDir, mirrorRoot))) ?? [])
      : [];
    return parseClaudeToolResultPath(targetPath, configDirs, [...shadowDirs, ...twinDirs]);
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
