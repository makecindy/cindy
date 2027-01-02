import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { sanitizeClaudeProjectKey } from '@cindy/maker-core';

import { createProviderToolResultsInterceptor } from '../providerToolResults.js';
import type { TunnelHttpRequest } from '../tunnel.js';
import { LEGACY_WORKSPACE_SEGMENTS, namedWorkspaceSegments } from '../../workspaceNames.js';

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

    expect(await intercept(mcpCallRequest('Read', { file_path: spilledFile }))).toBeNull();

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

  it('reads results through an engine directory whose projects folder links to the login directory', async () => {
    const root = await makeTempDir();
    const shadowDir = path.join(root, 'task');
    const loginDir = path.join(root, 'login');
    const engineDir = path.join(root, 'engine');
    await Promise.all([shadowDir, path.join(loginDir, 'projects'), engineDir].map((dir) => fs.mkdir(dir, { recursive: true })));
    await fs.symlink(path.join(loginDir, 'projects'), path.join(engineDir, 'projects'), 'junction');
    const file = path.join(engineDir, 'projects', sanitizeClaudeProjectKey(await fs.realpath(shadowDir)), 'sid', 'tool-results', 'big.txt');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'saved result', 'utf8');
    const intercept = createProviderToolResultsInterceptor({
      shadowDir, getClaudeConfigDirs: () => [engineDir], isAuthorized: () => true,
    });
    expect((await intercept(mcpCallRequest('Read', { file_path: file })))?.body?.toString('utf8')).toContain('saved result');
  });

  it('reads results saved under either directory layout of the same task, never those of another task', async () => {
    const root = await makeTempDir();
    const controllerKey = '0123456789abcdef';
    const configDir = path.join(root, 'claude-home');
    const mirrorOf = (task: string) => path.join(root, 'workspaces', controllerKey, task, 'fs');
    const layouts = [LEGACY_WORKSPACE_SEGMENTS, namedWorkspaceSegments(controllerKey)];
    const dirOf = (task: string, segments: readonly string[]) => path.join(mirrorOf(task), 'workspace', ...segments);
    await Promise.all(['t1', 't2'].map((task) => fs.mkdir(mirrorOf(task), { recursive: true })));
    const save = async (task: string, segments: readonly string[]) => {
      const project = path.join(await fs.realpath(mirrorOf(task)), path.relative(mirrorOf(task), dirOf(task, segments)));
      const file = path.join(configDir, 'projects', sanitizeClaudeProjectKey(project), 'sid', 'tool-results', 'big.txt');
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, `saved by ${task}`, 'utf8');
      return file;
    };
    for (const current of layouts) {
      const shadowDir = dirOf('t1', current);
      await fs.mkdir(shadowDir, { recursive: true });
      const intercept = createProviderToolResultsInterceptor({
        shadowDir, mirrorRoot: mirrorOf('t1'), getClaudeConfigDirs: () => [configDir], isAuthorized: () => true,
      });
      for (const saved of layouts) {
        const own = await intercept(mcpCallRequest('Read', { file_path: await save('t1', saved) }));
        expect(own?.body?.toString('utf8')).toContain('saved by t1');
        expect(await intercept(mcpCallRequest('Read', { file_path: await save('t2', saved) }))).toBeNull();
      }
    }
  });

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

    const escapeRes = await intercept(mcpCallRequest('Read', { file_path: escapedLink }));
    expect(escapeRes).not.toBeNull();
    const escapeBody = JSON.parse(escapeRes!.body!.toString('utf8')) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(escapeBody.result.isError).toBe(true);
    expect(escapeBody.result.content[0].text).not.toContain('TOP_SECRET_VALUE');

    const redirectedBucket = path.join(ownProjectDir, 'other-sdk-session', 'tool-results');
    await fs.mkdir(path.dirname(redirectedBucket));
    await fs.symlink(siblingToolResults, redirectedBucket, 'junction');
    const redirected = await intercept(mcpCallRequest('Read', { file_path: path.join(redirectedBucket, 'other.txt') }));
    expect(redirected).not.toBeNull();
    expect(JSON.parse(redirected!.body!.toString('utf8')).result.isError).toBe(true);

    expect(await intercept(mcpCallRequest('Read', { file_path: siblingFile }))).toBeNull();
    expect(await intercept(mcpCallRequest('Read', { file_path: transcriptFile }))).toBeNull();
    expect(await intercept(mcpCallRequest('Read', { file_path: path.join(ownToolResults, '..', '..', 'sid-1.jsonl') }))).toBeNull();
    expect(await intercept(mcpCallRequest('Write', { file_path: normalSpill, content: 'mutated' }))).toBeNull();

    const bashRes = await intercept(mcpCallRequest('Bash', { command: `cat ${normalSpill}` }));
    expect(bashRes).not.toBeNull();
    const bashBody = JSON.parse(bashRes!.body!.toString('utf8')) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(bashBody.result.isError).toBe(true);
    expect(bashBody.result.content[0].text).toContain('Read');

    authorized = false;
    expect(await intercept(mcpCallRequest('Read', { file_path: normalSpill }))).toBeNull();
  });
});
