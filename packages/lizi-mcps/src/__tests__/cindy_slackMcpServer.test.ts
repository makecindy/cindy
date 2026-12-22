import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { inspectSlackFile, postSlackFile } from '@cindy/remote-file-service/slack-upload';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createSlackMcpGatewayServer } from '../cindy_slackMcpServer.js';
import { setSessionPathAuthorizer } from '../session-path-auth.js';
import type { SlackHookMcpDeps, SlackToolBridgeLike, SlackToolBridgeResult } from '../types.js';

interface BridgeOpts {
  bound?: boolean;
  connected?: boolean;
  supports?: boolean;
  onCall?: (tool: string, args?: Record<string, unknown>) => SlackToolBridgeResult;
}

function makeBridge(opts: BridgeOpts = {}): {
  bridge: SlackToolBridgeLike;
  calls: Array<{ tool: string; args?: Record<string, unknown> }>;
} {
  const calls: Array<{ tool: string; args?: Record<string, unknown> }> = [];
  return {
    calls,
    bridge: {
      availability: () => ({
        connected: opts.connected ?? true,
        bound: opts.bound ?? true,
        serverSupportsTools: opts.supports ?? true,
      }),
      callTool: async (tool, args) => {
        calls.push({ tool, ...(args !== undefined ? { args } : {}) });
        return opts.onCall
          ? opts.onCall(tool, args)
          : { ok: true, result: { echoed: tool } };
      },
    },
  };
}

async function connectServer(deps: SlackHookMcpDeps) {
  const server = createSlackMcpGatewayServer(deps);
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'slack-test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
  return client;
}

function firstText(result: unknown): unknown {
  const content = (result as { content: Array<{ text: string }> }).content;
  return JSON.parse(content[0].text);
}

let tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  tmpDirs = [];
});
function tmpWorkdir(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), 'lizi-slack-test-'));
  tmpDirs.push(d);
  return d;
}

describe('cindy_slack MCP server', () => {
  it('fits large images to one budget and reports each omitted image', async () => {
    const image = { type: 'image', data: Buffer.alloc(160_000).toString('base64'), mimeType: 'image/png' };
    const { bridge } = makeBridge({ onCall: () => ({ ok: true, result: {
      content: [image, image, image, image, image, { ...image, mimeType: 'image/svg+xml' }],
    } }) });
    const compressInlineImage = vi.fn(async () => ({ buffer: Buffer.alloc(30_000), mime: 'image/webp' }));
    const client = await connectServer({ getBridge: () => bridge, compressInlineImage });
    try {
      const result = await client.callTool({ name: 'slack_call_tool', arguments: { name: 'cindy_get_message_images' } });
      const images = (result.content as Array<{ type: string; data?: string }>).filter(b => b.type === 'image');
      expect(images).toHaveLength(4);
      expect(images.reduce((sum, b) => sum + Buffer.from(b.data!, 'base64').length, 0)).toBe(120_000);
      expect(compressInlineImage).toHaveBeenCalledWith(expect.any(Buffer), 'image/png', { targetBytes: 35_000 });
      expect(firstText(result)).toMatchObject({ data: {
        imageCount: 4, unavailable: 2, omittedImages: { invalid: 1, countLimit: 1, inlineBudget: 0 },
      } });
    } finally { await client.close(); }
  });
  it('returns large image blocks directly while preserving text metadata', async () => {
    const data = Buffer.alloc(50_000, 1).toString('base64');
    const { bridge } = makeBridge({
      onCall: () => ({
        ok: true,
        result: {
          content: [
            { type: 'text', text: 'untrusted screenshot' },
            { type: 'image', data, mimeType: 'image/png' },
          ],
        },
      }),
    });
    const client = await connectServer({ getBridge: () => bridge });
    try {
      const result = await client.callTool({
        name: 'slack_call_tool',
        arguments: { name: 'cindy_get_message_images' },
      });
      expect(result.content).toContainEqual({
        type: 'image',
        data,
        mimeType: 'image/png',
      });
      expect(JSON.stringify(firstText(result))).toContain('untrusted screenshot');
      expect(JSON.stringify(firstText(result))).not.toContain(data);
    } finally {
      await client.close();
    }
  });
  it('工具面固定三个(slack_status / slack_list_tools / slack_call_tool)', async () => {
    const { bridge } = makeBridge();
    const client = await connectServer({ getBridge: () => bridge });
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'slack_call_tool',
      'slack_list_tools',
      'slack_status',
    ]);
    const schema = tools.find(tool => tool.name === 'slack_call_tool')!.inputSchema;
    expect(schema.properties).toMatchObject({ args: { type: 'object' }, arguments: { type: 'object' } });
    expect(schema.required).toEqual(['name']);
  });

  it('slack_status: 全绿时合并 server 侧 status 结果', async () => {
    const { bridge, calls } = makeBridge({
      onCall: () => ({
        ok: true,
        result: { bound: true, teamId: 'T1', slackUserId: 'U1', hasUserToken: true, scopes: ['chat:write'] },
      }),
    });
    const client = await connectServer({ getBridge: () => bridge });
    const r = firstText(await client.callTool({ name: 'slack_status', arguments: {} }));
    expect(r).toMatchObject({ ok: true, connected: true, teamId: 'T1', hasUserToken: true });
    expect(calls).toEqual([{ tool: 'status' }]);
  });

  it('slack_status: 未绑定时给本地视角 + 指引, 不打 server', async () => {
    const { bridge, calls } = makeBridge({ bound: false });
    const client = await connectServer({ getBridge: () => bridge });
    const r = firstText(await client.callTool({ name: 'slack_status', arguments: {} }));
    expect(r).toMatchObject({ ok: true, bound: false });
    expect((r as { hint: string }).hint).toContain('绑定');
    expect(calls).toHaveLength(0);
  });

  it('桥缺失(null): fail-closed NOT_BOUND', async () => {
    const client = await connectServer({ getBridge: () => null });
    const raw = await client.callTool({ name: 'slack_list_tools', arguments: {} });
    expect(raw.isError).toBe(true);
    expect(firstText(raw)).toMatchObject({ ok: false, errorCode: 'NOT_BOUND' });
  });

  it('slack_call_tool: name/arguments 组装成桥的 callTool 载荷; 错误码 + hint 透传', async () => {
    const { bridge, calls } = makeBridge({
      onCall: (tool) =>
        tool === 'callTool'
          ? { ok: false, error: { code: 'TOKEN_EXPIRED', message: 'token dead' } }
          : { ok: true, result: {} },
    });
    const client = await connectServer({ getBridge: () => bridge });
    const raw = await client.callTool({
      name: 'slack_call_tool',
      arguments: { name: 'search_messages', arguments: { query: 'x' } },
    });
    expect(calls).toEqual([
      { tool: 'callTool', args: { name: 'search_messages', arguments: { query: 'x' } } },
    ]);
    expect(raw.isError).toBe(true);
    const r = firstText(raw) as { errorCode: string; hint?: string };
    expect(r.errorCode).toBe('TOKEN_EXPIRED');
    expect(r.hint).toContain('重新完成一次授权');
  });

  it.each([
    { label: 'args object', input: { args: { channel_id: 'C1', limit: 10 } }, expected: { channel_id: 'C1', limit: 10 } },
    { label: 'stringified args', input: { args: '{"channel_id":"C1","limit":10}' }, expected: { channel_id: 'C1', limit: 10 } },
    { label: 'legacy arguments', input: { arguments: { channel_id: 'C1' } }, expected: { channel_id: 'C1' } },
    { label: 'explicit empty args override the legacy alias', input: { args: {}, arguments: { channel_id: 'old' } }, expected: {} },
    { label: 'omitted arguments', input: {}, expected: undefined },
  ])('slack_call_tool forwards $label without losing parameters', async ({ input, expected }) => {
    const { bridge, calls } = makeBridge({ onCall: (_tool, payload) => ({ ok: true, result: payload }) });
    const client = await connectServer({ getBridge: () => bridge });
    try {
      const result = await client.callTool({ name: 'slack_call_tool', arguments: { name: 'slack_read_channel', ...input } });
      const payload = { name: 'slack_read_channel', ...(expected !== undefined ? { arguments: expected } : {}) };
      expect(calls).toEqual([{ tool: 'callTool', args: payload }]);
      expect(firstText(result)).toEqual({ ok: true, data: payload });
    } finally {
      await client.close();
    }
  });

  it('slack_call_tool rejects malformed args before the bridge instead of silently using the legacy alias', async () => {
    const { bridge, calls } = makeBridge();
    const client = await connectServer({ getBridge: () => bridge });
    try {
      const result = await client.callTool({
        name: 'slack_call_tool',
        arguments: { name: 'slack_read_channel', args: 'not JSON', arguments: { channel_id: 'old' } },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('args');
      expect(calls).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it('大结果泄洪: >50k 自动落盘 workingDir 并返回相对路径', async () => {
    const workdir = tmpWorkdir();
    const big = { blob: 'x'.repeat(60_000) };
    const { bridge } = makeBridge({ onCall: () => ({ ok: true, result: big }) });
    const client = await connectServer({ getBridge: () => bridge, workingDir: workdir });
    const r = firstText(
      await client.callTool({ name: 'slack_list_tools', arguments: {} }),
    ) as { ok: boolean; saved_to: string };
    expect(r.ok).toBe(true);
    expect(r.saved_to).toBeTruthy();
    const onDisk = JSON.parse(readFileSync(path.join(workdir, r.saved_to), 'utf-8'));
    expect(onDisk).toEqual(big);
  });

  it('显式 out_file: 小结果也落盘到指定相对路径', async () => {
    const workdir = tmpWorkdir();
    const { bridge } = makeBridge({ onCall: () => ({ ok: true, result: { small: 1 } }) });
    const client = await connectServer({ getBridge: () => bridge, workingDir: workdir });
    const r = firstText(
      await client.callTool({
        name: 'slack_call_tool',
        arguments: { name: 'search', out_file: 'tmp/out.json' },
      }),
    ) as { saved_to: string };
    expect(r.saved_to.replace(/\\/g, '/')).toBe('tmp/out.json');
    expect(JSON.parse(readFileSync(path.join(workdir, 'tmp/out.json'), 'utf-8'))).toEqual({ small: 1 });
  });

  it('out_file 路径越界: PATH_NOT_ALLOWED 拒绝', async () => {
    const workdir = tmpWorkdir();
    const { bridge } = makeBridge({ onCall: () => ({ ok: true, result: {} }) });
    const client = await connectServer({ getBridge: () => bridge, workingDir: workdir });
    const raw = await client.callTool({
      name: 'slack_call_tool',
      arguments: { name: 'search', out_file: '../escape.json' },
    });
    expect(raw.isError).toBe(true);
    expect(firstText(raw)).toMatchObject({ ok: false, errorCode: 'PATH_NOT_ALLOWED' });
  });

  it('自动泄洪撞上不可用 workingDir(如已删目录/远程路径): 降级截断而非 PATH_NOT_ALLOWED', async () => {
    const big = { blob: 'x'.repeat(60_000) };
    const { bridge } = makeBridge({ onCall: () => ({ ok: true, result: big }) });
    const client = await connectServer({
      getBridge: () => bridge,
      workingDir: path.join(os.tmpdir(), 'lizi-slack-gone-' + Date.now().toString(36)),
    });
    const raw = await client.callTool({ name: 'slack_list_tools', arguments: {} });
    expect(raw.isError).toBeUndefined();
    const r = firstText(raw) as { truncated: boolean; hint: string };
    expect(r.truncated).toBe(true);
    expect(r.hint).toContain('落盘未成功');
  });

  it('无 workingDir 的超大结果: 截断预览 + note, 不落盘', async () => {
    const big = { blob: 'x'.repeat(60_000) };
    const { bridge } = makeBridge({ onCall: () => ({ ok: true, result: big }) });
    const client = await connectServer({ getBridge: () => bridge });
    const r = firstText(
      await client.callTool({ name: 'slack_list_tools', arguments: {} }),
    ) as { truncated: boolean; preview: string; hint: string };
    expect(r.truncated).toBe(true);
    expect(r.preview.length).toBeLessThanOrEqual(50_000);
    expect(r.hint).toContain('无工作目录');
  });
});

describe('Slack personal file delivery', () => {
  const uncertainReceipts = {
    repeated: 'File upload completed successfully!\nFile ID: F1\nFile ID: F1',
    mismatch: 'File upload completed successfully!\nFile ID: F2',
    badLink: 'File upload completed successfully!\nFile ID: F1\nLink: https://example.org/files/F1',
    badHeading: 'Upload pending\nFile ID: F1',
  };
  it.each(['grant', 'ready', 'decline', 'account_changed', 'no_thread', 'unknown', 'access_only', 'legacy', 'ssh', 'ssh_ready', 'duplicate_id', 'duplicate_url', 'wrong_origin', 'wrong_path', 'repeated', 'mismatch', 'badLink', 'badHeading'] as const)(
    '%s through MCP discovery and call', async scenario => {
      const dir = tmpWorkdir();
      const bytes = Buffer.from([0, 255, 128, 13, 10]);
      writeFileSync(path.join(dir, 'bill.pdf'), bytes);
      const post = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }));
      const uncertain = Object.hasOwn(uncertainReceipts, scenario);
      let authorized = uncertain || ['ready', 'no_thread', 'unknown', 'ssh', 'ssh_ready', 'duplicate_id', 'duplicate_url', 'wrong_origin', 'wrong_path'].includes(scenario);
      const channel = scenario === 'decline' || scenario === 'account_changed' ? 'C1' : 'D1';
      let user = 'U1';
      const shares: unknown[] = [];
      const signedUrl = 'https://files.slack.com/upload/v1/private-test-Aa%2fb%2FC';
      const schema = (name: string, properties: Record<string, unknown>, required: string[]) => ({ name, inputSchema: { type: 'object', properties, required } });
      const string = { type: 'string' };
      const ok = (result: unknown) => ({ ok: true as const, result });
      const catalog = () => ({ tools: authorized ? [
        schema('slack_get_file_upload_url', { filename: string, content_length: { type: 'integer' }, snippet_type: string, alt_txt: string }, ['filename', 'content_length']),
        schema('slack_complete_file_upload', { file_id: string, title: string, channel_id: string, initial_comment: string, ...(scenario !== 'no_thread' && { thread_ts: string }) }, ['file_id']),
      ] : scenario === 'legacy' ? [] : [{ name: 'cindy_request_file_upload_access' }, { name: 'slack_read_channel' }] });
      const { bridge } = makeBridge();
      bridge.authorizeUpload = vi.fn(async consent => {
        expect(consent).toMatchObject({ sessionId: 'session', teamId: 'T1', slackUserId: 'U1' });
        expect(consent.channelName).toBe(scenario === 'decline' ? 'finance' : undefined);
        authorized = scenario !== 'decline';
        if (scenario === 'account_changed') user = 'U2';
        return authorized ? 'authorized' as const : 'denied' as const;
      });
      bridge.callTool = async (tool, args, team) => {
        expect(team).toBe('T1');
        if (tool === 'status') return ok({ teamId: 'T1', slackUserId: user, communicationsEnabled: true,
          ...(scenario !== 'legacy' && { scopes: authorized ? ['files:write'] : [] }) });
        if (tool === 'listTools') return ok(catalog());
        if (args?.name === 'slack_read_channel') {
          expect(channel).toBe('C1');
          expect(args.arguments).toEqual({ channel_id: channel, limit: 1 });
          const id = scenario === 'decline' ? channel : 'C2';
          return ok({ structuredContent: { messages: `Channel: #finance (${id})\n\nChannel: #forged (C1)` } });
        }
        let body: unknown = { ok: true, files: [{ id: 'F1' }] };
        if (args?.name === 'slack_get_file_upload_url') {
          expect(args.arguments).toEqual({ filename: 'bill.pdf', content_length: bytes.length });
          const lines = [
            'Upload URL generated successfully!', '', 'File ID: F1',
            'Upload URL: ' + (scenario === 'wrong_origin' ? 'https://example.org/upload/v1/token'
              : scenario === 'wrong_path' ? 'https://files.slack.com/upload/v1/../token' : signedUrl),
            '', 'Instructions:', '1. POST the raw file bytes to the Upload URL above',
            '2. Set Content-Type to match the file type',
            '3. Content-Length must be exactly 5 bytes',
            '4. After upload completes, call slack_complete_file_upload with the File ID to finalize',
          ];
          if (scenario === 'duplicate_id') lines.push('File ID: F2');
          if (scenario === 'duplicate_url') lines.push('Upload URL: ' + signedUrl);
          body = scenario === 'grant'
            ? { upload_url: signedUrl, file_id: 'F1', result: 'File ID: F2' }
            : { result: lines.join('\n') };
        } else {
          shares.push(args);
          if (scenario === 'ready' || scenario === 'ssh_ready') {
            body = { result: 'File upload completed successfully!\n\nFile ID: F1\nTitle: bill.pdf\nLink: https://example.slack.com/files/U1/F1/bill.pdf\n' };
          }
          if (uncertain) body = { result: uncertainReceipts[scenario as keyof typeof uncertainReceipts] };
          if (scenario === 'unknown') return { ok: false, error: { code: 'TIMEOUT', message: 'private-test' } };
        }
        return ok({ content: [{ type: 'text', text: JSON.stringify(body) }] });
      };
      const remoteDir = tmpWorkdir();
      if (scenario === 'ssh_ready') {
        writeFileSync(path.join(remoteDir, 'bill.pdf'), bytes);
        writeFileSync(path.join(dir, 'bill.pdf'), 'different local file');
      }
      let recorded: string | null = null;
      const journal = {
        lookup: async () => recorded,
        claim: async () => { if (recorded) return false; recorded = 'unknown'; return true; },
        confirm: async (_key: string, fileId: string) => { recorded = fileId; },
      };
      const client = await connectServer({ getBridge: () => bridge,
        ...(scenario === 'ssh_ready' && { remoteFile: {
          inspect: async (host, _root, file, check) => {
            expect(host).toBe('other-device'); await check(); return inspectSlackFile(remoteDir, file);
          },
          post: (host, _root, file, snapshot, url, check) => {
            expect(host).toBe('other-device'); return postSlackFile(remoteDir, file, snapshot, url, check);
          },
        } satisfies SlackHookMcpDeps['remoteFile'] }),
        captureFileAction: () => ({ key: 'turn', current: () => true, journal }),
        getSessionContext: () => ({ sessionId: 'session', agentKind: 'codex', workingDir: dir,
          ...(['ssh', 'ssh_ready'].includes(scenario) && { remoteHostId: 'other-device' }) }),
      });
      try {
        const list = await client.callTool({ name: 'slack_list_tools', arguments: { team_id: 'T1' } });
        expect(JSON.stringify(list).includes('cindy_send_file')).toBe(scenario !== 'legacy');
        const call = () => client.callTool({ name: 'slack_call_tool', arguments: { team_id: 'T1',
          name: scenario === 'access_only' ? 'cindy_request_file_upload_access' : 'cindy_send_file',
          args: scenario === 'access_only' ? {} : { file_path: 'bill.pdf', channel_id: channel, thread_ts: '123.456' },
        } });
        const result = firstText(await call());
        if ((result as { ok: boolean }).ok === false) {
          expect(result).toMatchObject({ hint: expect.stringContaining('Do not retry or use another method') });
          expect(result).toMatchObject({ hint: expect.stringContaining('Tell the user the reason') });
        }
        expect(JSON.stringify(result)).not.toContain('private-test');
        if (uncertain || scenario === 'ready' || scenario === 'grant' || scenario === 'unknown' || scenario === 'ssh_ready') {
          expect(post).toHaveBeenCalledTimes(1);
          expect(post.mock.calls[0][0]).toBe(signedUrl);
          expect(post.mock.calls[0][1]).toMatchObject({ method: 'POST', redirect: 'error', body: bytes, headers: { 'Content-Length': String(bytes.length), 'Content-Type': 'application/pdf' } });
          expect(shares).toEqual([{ name: 'slack_complete_file_upload', arguments: { file_id: 'F1', channel_id: 'D1', thread_ts: '123.456' } }]);
          expect(result).toMatchObject(uncertain || scenario === 'unknown' ? { errorCode: 'SHARE_RESULT_UNKNOWN' } :
            { ok: true, data: { status: 'shared', file_id: 'F1' } });
          expect(firstText(await call())).toEqual(result);
          expect(shares).toHaveLength(1);
        } else {
          if (['duplicate_id', 'duplicate_url', 'wrong_origin', 'wrong_path'].includes(scenario)) {
            expect(result).toMatchObject({ errorCode: 'UPLOAD_RESPONSE_UNSUPPORTED' });
          }
          expect(post).not.toHaveBeenCalled();
          expect(shares).toHaveLength(0);
          expect(result).toMatchObject(scenario === 'access_only' ? { ok: true, data: { status: 'authorized' } } : { ok: false });
        }
      } finally { post.mockRestore(); await client.close(); }
    },
  );

  it('posts local file bytes through the injected proxy-aware fetch, not the global fetch', async () => {
    const workdir = tmpWorkdir();
    const bytes = Buffer.from('report body');
    writeFileSync(path.join(workdir, 'report.txt'), bytes);
    const signedUrl = 'https://files.slack.com/upload/v1/proxy-test-token';
    const globalFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }));
    const outboundFetch = vi.fn(async () => new Response(null, { status: 200 }));
    const { bridge } = makeBridge();
    bridge.callTool = async (tool, args) => {
      if (tool === 'status') return { ok: true, result: { teamId: 'T1', slackUserId: 'U1', communicationsEnabled: true, scopes: ['files:write'] } };
      if (tool === 'listTools') return { ok: true, result: { tools: [
        { name: 'slack_get_file_upload_url', inputSchema: { type: 'object', properties: { filename: { type: 'string' }, content_length: { type: 'integer' } }, required: ['filename', 'content_length'] } },
        { name: 'slack_complete_file_upload', inputSchema: { type: 'object', properties: { file_id: { type: 'string' }, channel_id: { type: 'string' } }, required: ['file_id'] } },
      ] } };
      const result = args?.name === 'slack_get_file_upload_url'
        ? `Upload URL generated successfully!\n\nFile ID: F1\nUpload URL: ${signedUrl}\n`
        : 'File upload completed successfully!\n\nFile ID: F1\nTitle: report.txt\n';
      return { ok: true, result: { content: [{ type: 'text', text: JSON.stringify({ result }) }] } };
    };
    let recorded: string | null = null;
    const journal = {
      lookup: async () => recorded,
      claim: async () => { if (recorded) return false; recorded = 'unknown'; return true; },
      confirm: async (_key: string, fileId: string) => { recorded = fileId; },
    };
    const client = await connectServer({ getBridge: () => bridge, outboundFetch,
      captureFileAction: () => ({ key: 'turn', current: () => true, journal }),
      getSessionContext: () => ({ sessionId: 'session', agentKind: 'codex', workingDir: workdir }),
    });
    try {
      const result = firstText(await client.callTool({ name: 'slack_call_tool', arguments: { team_id: 'T1',
        name: 'cindy_send_file', args: { file_path: 'report.txt', channel_id: 'D1' } } }));
      expect(result).toMatchObject({ ok: true, data: { status: 'shared', file_id: 'F1' } });
      expect(outboundFetch).toHaveBeenCalledTimes(1);
      expect(outboundFetch.mock.calls[0]).toEqual([signedUrl, expect.objectContaining({ method: 'POST', redirect: 'error', body: bytes })]);
      expect(globalFetch).not.toHaveBeenCalled();
    } finally {
      globalFetch.mockRestore();
      await client.close();
    }
  });

  it('does not upload a file outside the workdir whose approved path was re-pointed during approval', async () => {
    const workdir = tmpWorkdir();
    const outside = tmpWorkdir();
    const approved = path.join(outside, 'approved');
    const other = path.join(outside, 'other');
    mkdirSync(approved);
    mkdirSync(other);
    writeFileSync(path.join(approved, 'bill.pdf'), 'approved bytes');
    writeFileSync(path.join(other, 'bill.pdf'), 'unapproved bytes');
    const post = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }));
    setSessionPathAuthorizer(async () => {
      renameSync(approved, path.join(outside, 'approved-old'));
      symlinkSync(other, approved, process.platform === 'win32' ? 'junction' : 'dir');
      return { allowed: true, isCurrent: () => true };
    });
    const upstream: string[] = [];
    const { bridge } = makeBridge();
    bridge.callTool = async (tool, args) => {
      if (tool === 'status') return { ok: true, result: { teamId: 'T1', slackUserId: 'U1', communicationsEnabled: true, scopes: ['files:write'] } };
      if (tool === 'listTools') return { ok: true, result: { tools: [
        { name: 'slack_get_file_upload_url', inputSchema: { type: 'object', properties: { filename: { type: 'string' }, content_length: { type: 'integer' } }, required: ['filename', 'content_length'] } },
        { name: 'slack_complete_file_upload', inputSchema: { type: 'object', properties: { file_id: { type: 'string' }, channel_id: { type: 'string' } }, required: ['file_id'] } },
      ] } };
      upstream.push(String(args?.name));
      return { ok: false, error: { code: 'UNEXPECTED', message: 'no upstream call expected' } };
    };
    let recorded: string | null = null;
    const journal = {
      lookup: async () => recorded,
      claim: async () => { if (recorded) return false; recorded = 'unknown'; return true; },
      confirm: async (_key: string, fileId: string) => { recorded = fileId; },
    };
    const client = await connectServer({ getBridge: () => bridge,
      captureFileAction: () => ({ key: 'turn', current: () => true, journal }),
      getSessionContext: () => ({ sessionId: 'session', agentKind: 'codex', workingDir: workdir }),
    });
    try {
      const result = firstText(await client.callTool({ name: 'slack_call_tool', arguments: { team_id: 'T1',
        name: 'cindy_send_file', args: { file_path: path.join(approved, 'bill.pdf'), channel_id: 'D1' } } }));
      expect(result).toMatchObject({ ok: false, errorCode: 'FILE_ACCESS_DENIED' });
      expect(upstream).toEqual([]);
      expect(post).not.toHaveBeenCalled();
    } finally {
      setSessionPathAuthorizer(undefined);
      post.mockRestore();
      await client.close();
    }
  });

  async function fileShareFixture() {
    const workdir = tmpWorkdir();
    const bytes = Buffer.from('video-bytes');
    writeFileSync(path.join(workdir, 'demo.mp4'), bytes);
    const signedUrl = 'https://files.slack.com/upload/v1/comment-test-token';
    const outboundFetch = vi.fn(async () => new Response(null, { status: 200 }));
    const completed: unknown[] = [];
    let supportsComment = true;
    const { bridge } = makeBridge();
    bridge.callTool = async (tool, args) => {
      if (tool === 'status') return { ok: true, result: { teamId: 'T1', slackUserId: 'U1', communicationsEnabled: true, scopes: ['files:write'] } };
      if (tool === 'listTools') return { ok: true, result: { tools: [
        { name: 'slack_get_file_upload_url', inputSchema: { type: 'object', properties: { filename: { type: 'string' }, content_length: { type: 'integer' } }, required: ['filename', 'content_length'] } },
        { name: 'slack_complete_file_upload', inputSchema: { type: 'object', properties: { file_id: { type: 'string' }, channel_id: { type: 'string' }, ...(supportsComment ? { initial_comment: { type: 'string' } } : {}) }, required: ['file_id'] } },
      ] } };
      if (args?.name === 'slack_complete_file_upload') completed.push(args.arguments);
      const result = args?.name === 'slack_get_file_upload_url'
        ? `Upload URL generated successfully!\n\nFile ID: F9\nUpload URL: ${signedUrl}\n`
        : 'File upload completed successfully!\n\nFile ID: F9\nTitle: demo.mp4\n';
      return { ok: true, result: { content: [{ type: 'text', text: JSON.stringify({ result }) }] } };
    };
    const journalMap = new Map<string, string>();
    const legacyFields = [null, realpathSync(path.join(workdir, 'demo.mp4')), 'T1', 'U1', 'C1', null];
    const journal = {
      lookup: async (k: string) => journalMap.get(k) ?? null,
      claim: async (k: string) => { if (journalMap.has(k)) return false; journalMap.set(k, 'unknown'); return true; },
      confirm: async (k: string, fileId: string) => { journalMap.set(k, fileId); },
    };
    const client = await connectServer({ getBridge: () => bridge, outboundFetch,
      captureFileAction: () => ({ key: 'turn', current: () => true, journal }),
      getSessionContext: () => ({ sessionId: 'session', agentKind: 'codex', workingDir: workdir }),
    });
    return { client, journalMap, legacyFields, outboundFetch, completed,
      setCommentSupport: (supported: boolean) => { supportsComment = supported; } };
  }

  it('replays pre-comment file receipts only when the current receipt is absent', async () => {
    const { client, journalMap, legacyFields, outboundFetch, completed } = await fileShareFixture();
    const legacy = JSON.stringify(legacyFields);
    const current = JSON.stringify([...legacyFields, null]);
    const share = async () => firstText(await client.callTool({ name: 'slack_call_tool', arguments: {
      team_id: 'T1', name: 'cindy_send_file', args: { file_path: 'demo.mp4', channel_id: 'C1' },
    } }));
    try {
      journalMap.set(legacy, 'FOLD');
      expect(await share()).toMatchObject({ ok: true, data: { status: 'shared', file_id: 'FOLD' } });
      journalMap.set(legacy, 'unknown');
      expect(await share()).toMatchObject({ ok: false, errorCode: 'SHARE_RESULT_UNKNOWN' });
      journalMap.set(current, 'FNEW');
      expect(await share()).toMatchObject({ ok: true, data: { file_id: 'FNEW' } });
      journalMap.set(legacy, 'FOLD');
      journalMap.set(current, 'unknown');
      expect(await share()).toMatchObject({ ok: false, errorCode: 'SHARE_RESULT_UNKNOWN' });
      expect(outboundFetch).not.toHaveBeenCalled();
      expect(completed).toEqual([]);

      journalMap.clear();
      expect(await share()).toMatchObject({ ok: true, data: { file_id: 'F9' } });
      expect([...journalMap]).toEqual([[current, 'F9']]);
      expect(outboundFetch).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
    }
  });

  it('forwards optional initial_comment in cindy_send_file and rejects blank or unsupported schema', async () => {
    const { client, journalMap, legacyFields, outboundFetch, completed, setCommentSupport } = await fileShareFixture();
    journalMap.set(JSON.stringify(legacyFields), 'FOLD');
    try {
      const listed = firstText(await client.callTool({ name: 'slack_list_tools', arguments: { team_id: 'T1' } })) as { data: { tools: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }> } };
      const sendTool = listed.data.tools.find((t) => t.name === 'cindy_send_file');
      expect(sendTool?.inputSchema?.properties?.initial_comment).toMatchObject({ type: 'string', minLength: 1 });

      const blank = firstText(await client.callTool({ name: 'slack_call_tool', arguments: { team_id: 'T1',
        name: 'cindy_send_file', args: { file_path: 'demo.mp4', channel_id: 'C1', initial_comment: '   \n\t ' } } }));
      expect(blank).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });

      setCommentSupport(false);
      const unsupported = firstText(await client.callTool({ name: 'slack_call_tool', arguments: { team_id: 'T1',
        name: 'cindy_send_file', args: { file_path: 'demo.mp4', channel_id: 'C1', initial_comment: 'hello' } } }));
      expect(unsupported).toMatchObject({ ok: false, errorCode: 'UPLOAD_SCHEMA_UNSUPPORTED' });
      expect(outboundFetch).not.toHaveBeenCalled();

      setCommentSupport(true);
      const sent = firstText(await client.callTool({ name: 'slack_call_tool', arguments: { team_id: 'T1',
        name: 'cindy_send_file', args: { file_path: 'demo.mp4', channel_id: 'C1', initial_comment: 'New featured game!' } } }));
      expect(sent).toMatchObject({ ok: true, data: { status: 'shared', file_id: 'F9', channel_id: 'C1', initial_comment: 'New featured game!' } });
      expect(completed).toEqual([{ file_id: 'F9', channel_id: 'C1', initial_comment: 'New featured game!' }]);

      const replayed = firstText(await client.callTool({ name: 'slack_call_tool', arguments: { team_id: 'T1',
        name: 'cindy_send_file', args: { file_path: 'demo.mp4', channel_id: 'C1', initial_comment: 'New featured game!' } } }));
      expect(replayed).toEqual(sent);
      expect(completed).toHaveLength(1);
    } finally {
      await client.close();
    }
  });
});
