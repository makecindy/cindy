// 测试价值
// - 生产入口与可观察结果：createProviderToolResultsInterceptor（runHost 隧道中拦截 Claude Code
//   `POST /mcp/cindy_exec` 的 Read/Bash 调用）在真实临时文件系统上的读取、分页、安全隔离与提示行为。
// - 业务/缺陷依据：远程 Claude Code 超长 MCP 输出落盘在提供端本机 `<CLAUDE_CONFIG_DIR>/projects/<shadowKey>/<sid>/tool-results/`，
//   转发到执行端读取会触发 ENOENT 与重复 Bash 重试空转。
// - 现有覆盖缺口：提供端本机 tool-results 拦截器为新增模块，需要端到端覆盖正常读取、多账号配置目录、
//   符号链接逃逸拒绝、跨任务隔离、非只读工具放行与 Bash 引导提示。
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { sanitizeClaudeProjectKey } from '@cindy/maker-core';

import { createProviderToolResultsInterceptor } from '../providerToolResults.js';
import type { TunnelHttpRequest } from '../tunnel.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-tool-results-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function mcpCallRequest(name: string, args: Record<string, unknown>, id: number | string = 1): TunnelHttpRequest {
  return {
    method: 'POST',
    path: '/mcp/cindy_exec',
    headers: [['content-type', 'application/json']],
    body: Buffer.from(JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    })),
  };
}

describe('createProviderToolResultsInterceptor', () => {
  it('reads spilled tool-results locally with pagination and respects dynamic multi-account CLAUDE_CONFIG_DIR', async () => {
    const root = await makeTempDir();
    const shadowDir = path.join(root, 'runs', 'ctrl-a', 'session-1', 'fs', 'repo');
    await fs.mkdir(shadowDir, { recursive: true });
    const accountConfigDir = path.join(root, 'claude-account-2');
    const realShadow = await fs.realpath(shadowDir);
    const toolResultsDir = path.join(
      accountConfigDir,
      'projects',
      sanitizeClaudeProjectKey(realShadow),
      'sdk-sid-123',
      'tool-results',
    );
    await fs.mkdir(toolResultsDir, { recursive: true });
    const spilledFile = path.join(toolResultsDir, 'mcp-cindy_scheduler-schedule_list-1.txt');
    await fs.writeFile(spilledFile, 'line-one\nline-two\nline-three\nline-four\n', 'utf8');

    const dynamicConfigDirs: string[] = [];
    const intercept = createProviderToolResultsInterceptor({
      shadowDir,
      getClaudeConfigDirs: () => dynamicConfigDirs,
      isAuthorized: () => true,
    });

    // 未登记该多账号配置目录前，不拦截。
    expect(await intercept(mcpCallRequest('Read', { file_path: spilledFile }))).toBeNull();

    // 登记多账号 CLAUDE_CONFIG_DIR 后，支持 offset/limit 精确分页读取。
    dynamicConfigDirs.push(accountConfigDir);
    const res = await intercept(mcpCallRequest('Read', { file_path: spilledFile, offset: 2, limit: 2 }, 'req-42'));
    expect(res).not.toBeNull();
    expect(res!.status).toBe(200);
    const body = JSON.parse(res!.body!.toString('utf8')) as {
      id: string;
      result: { isError?: boolean; content: Array<{ type: string; text: string }> };
    };
    expect(body.id).toBe('req-42');
    expect(body.result.isError).not.toBe(true);
    expect(body.result.content[0].text).toContain('2\tline-two');
    expect(body.result.content[0].text).toContain('3\tline-three');
    expect(body.result.content[0].text).not.toContain('line-four');
  });

  // PR #14276, unit: the production interceptor must leave an unverifiable
  // project key on the normal remote path, for both Read and Bash guidance.
  it.each(['', '-private-hash'])('does not intercept truncated project keys with suffix %j', async (suffix) => {
    const root = await makeTempDir();
    const shadowDir = path.join(root, 'x'.repeat(201), 'task');
    const configDir = path.join(root, 'claude-home');
    const projectKey = sanitizeClaudeProjectKey(shadowDir) + suffix;
    const filePath = path.join(configDir, 'projects', projectKey, 'sdk-sid', 'tool-results', 'output.txt');
    const intercept = createProviderToolResultsInterceptor({
      shadowDir,
      getClaudeConfigDirs: () => [configDir],
      isAuthorized: () => true,
    });

    expect(await intercept(mcpCallRequest('Read', { file_path: filePath }))).toBeNull();
    expect(await intercept(mcpCallRequest('Bash', { command: `cat "${filePath}"` }))).toBeNull();
  });

  it('rejects symlink escape outside tool-results and never intercepts sibling tasks, transcripts, writes, or unauthorized runs', async () => {
    const root = await makeTempDir();
    const shadowDir = path.join(root, 'runs', 'ctrl-a', 'session-1', 'fs', 'repo');
    const siblingShadowDir = path.join(root, 'runs', 'ctrl-a', 'session-2', 'fs', 'repo');
    await fs.mkdir(shadowDir, { recursive: true });
    await fs.mkdir(siblingShadowDir, { recursive: true });
    const configDir = path.join(root, 'claude-home');
    const realShadow = await fs.realpath(shadowDir);
    const realSibling = await fs.realpath(siblingShadowDir);

    const ownProjectDir = path.join(configDir, 'projects', sanitizeClaudeProjectKey(realShadow));
    const ownToolResults = path.join(ownProjectDir, 'sid-1', 'tool-results');
    const siblingToolResults = path.join(configDir, 'projects', sanitizeClaudeProjectKey(realSibling), 'sid-2', 'tool-results');
    await fs.mkdir(ownToolResults, { recursive: true });
    await fs.mkdir(siblingToolResults, { recursive: true });

    const secretOutside = path.join(root, 'secret.txt');
    await fs.writeFile(secretOutside, 'TOP_SECRET_VALUE', 'utf8');
    const escapedLink = path.join(ownToolResults, 'escape.txt');
    await fs.symlink(secretOutside, escapedLink);

    const transcriptFile = path.join(ownProjectDir, 'sid-1.jsonl');
    await fs.writeFile(transcriptFile, '{"secret":true}\n', 'utf8');
    const siblingFile = path.join(siblingToolResults, 'other.txt');
    await fs.writeFile(siblingFile, 'sibling-data', 'utf8');
    const normalSpill = path.join(ownToolResults, 'ok.txt');
    await fs.writeFile(normalSpill, 'ok-data', 'utf8');

    let authorized = true;
    const intercept = createProviderToolResultsInterceptor({
      shadowDir,
      getClaudeConfigDirs: () => [configDir],
      isAuthorized: () => authorized,
    });

    // 符号链接逃逸必须拒绝，绝不返回外部文件内容。
    const escapeRes = await intercept(mcpCallRequest('Read', { file_path: escapedLink }));
    expect(escapeRes).not.toBeNull();
    const escapeBody = JSON.parse(escapeRes!.body!.toString('utf8')) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(escapeBody.result.isError).toBe(true);
    expect(escapeBody.result.content[0].text).not.toContain('TOP_SECRET_VALUE');

    // The bucket itself must also stay anchored to the matched project.
    const redirectedBucket = path.join(ownProjectDir, 'other-sdk-session', 'tool-results');
    await fs.mkdir(path.dirname(redirectedBucket));
    await fs.symlink(siblingToolResults, redirectedBucket, 'junction');
    const redirected = await intercept(mcpCallRequest('Read', { file_path: path.join(redirectedBucket, 'other.txt') }));
    expect(redirected).not.toBeNull();
    expect(JSON.parse(redirected!.body!.toString('utf8')).result.isError).toBe(true);

    // 其他任务的 tool-results、会话 jsonl、路径穿越与 Write 工具绝不在提供端拦截。
    expect(await intercept(mcpCallRequest('Read', { file_path: siblingFile }))).toBeNull();
    expect(await intercept(mcpCallRequest('Read', { file_path: transcriptFile }))).toBeNull();
    expect(await intercept(mcpCallRequest('Read', { file_path: path.join(ownToolResults, '..', '..', 'sid-1.jsonl') }))).toBeNull();
    expect(await intercept(mcpCallRequest('Write', { file_path: normalSpill, content: 'mutated' }))).toBeNull();

    // Bash 引用本任务 tool-results 时返回明确 Read 引导，不执行命令。
    const bashRes = await intercept(mcpCallRequest('Bash', { command: `cat ${normalSpill}` }));
    expect(bashRes).not.toBeNull();
    const bashBody = JSON.parse(bashRes!.body!.toString('utf8')) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(bashBody.result.isError).toBe(true);
    expect(bashBody.result.content[0].text).toContain('Read');

    // 运行已关闭/撤销时拒绝服务。
    authorized = false;
    expect(await intercept(mcpCallRequest('Read', { file_path: normalSpill }))).toBeNull();
  });
});
