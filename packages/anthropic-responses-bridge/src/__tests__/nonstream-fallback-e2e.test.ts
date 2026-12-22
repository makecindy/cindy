import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { createResponsesHandler } from '../handler.js';

const E2E = process.env.BRIDGE_E2E === '1';
const ANSWER = 'nonstream fallback ok';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

function resolveClaudeBin(): string | null {
  const platformKey = `${process.platform}-${process.arch}`;
  const binFile = platformKey.startsWith('win32') ? 'claude.exe' : 'claude';
  const candidate = path.join(repoRoot, 'apps/claude-code-bin', platformKey, binFile);
  return fs.existsSync(candidate) ? candidate : null;
}

function sseFrame(event: Record<string, unknown>): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

function completeStream(): string {
  return [
    sseFrame({ type: 'response.created', response: { id: 'resp_stub', model: 'gpt-5.6-sol' } }),
    sseFrame({ type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message' } }),
    sseFrame({ type: 'response.output_text.delta', output_index: 0, delta: ANSWER }),
    sseFrame({ type: 'response.output_item.done', output_index: 0, item: { id: 'msg_1', type: 'message' } }),
    sseFrame({
      type: 'response.completed',
      response: { status: 'completed', usage: { input_tokens: 12, output_tokens: 5 } },
    }),
  ].join('');
}

interface ChainState {
  nonStream: number;
}

function startStubUpstream(state: ChainState): Promise<{ url: string; requests: () => number; close: () => Promise<void> }> {
  let seen = 0;
  const stalled: Array<{ destroy: () => void }> = [];
  const server: Server = createServer((req, res) => {
    req.on('data', () => { });
    req.on('end', () => {
      seen += 1;
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      if (state.nonStream === 0) {
        res.write(sseFrame({ type: 'response.created', response: { id: 'resp_stall', model: 'gpt-5.6-sol' } }));
        res.write(sseFrame({ type: 'response.output_item.added', output_index: 0, item: { id: 'msg_0', type: 'message' } }));
        setTimeout(() => res.destroy(), 50);
        return;
      }
      res.end(completeStream());
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests: () => seen,
        close: () => new Promise<void>((r) => {
          for (const s of stalled) s.destroy();
          server.close(() => r());
        }),
      });
    });
  });
}

function startBridge(upstreamBase: string, state: ChainState): Promise<{ url: string; close: () => Promise<void> }> {
  const handler = createResponsesHandler({
    providers: [{
      prefix: 'chatgpt/',
      upstreamBase,
      buildHeaders: async () => ({ authorization: 'Bearer stub' }),
    }],
  });
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        parsedBody = undefined;
      }
      if (parsedBody && typeof parsedBody === 'object' && (parsedBody as { stream?: unknown }).stream !== true) {
        state.nonStream += 1;
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
      }
      void handler.handle({
        parsedBody,
        ctx: { method: req.method ?? 'POST', url: req.url ?? '/', headers },
        res,
      });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

describe.skipIf(!E2E)('watchdog → 非流式 fallback → bridge(真实 claude 二进制,本地 stub 上游)', () => {
  it('上游中途断流 → cc 升级非流式 fallback → bridge 回完整 Message,cc 正常出答案', async (ctx) => {
    const claudeBin = resolveClaudeBin();
    if (!claudeBin) {
      console.warn(`跳过:本平台(${process.platform}-${process.arch})没有随包 claude 二进制`);
      ctx.skip();
      return;
    }
    const state: ChainState = { nonStream: 0 };
    const stub = await startStubUpstream(state);
    const bridge = await startBridge(stub.url, state);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-e2e-home-'));
    try {
      const child = spawn(claudeBin, [
        '--print',
        '--model', 'chatgpt/gpt-5.6-sol',
        `Reply with exactly: ${ANSWER}`,
      ], {
        env: {
          PATH: process.env.PATH ?? '',
          HOME: home,
          CLAUDE_CONFIG_DIR: home,
          ANTHROPIC_BASE_URL: bridge.url,
          ANTHROPIC_AUTH_TOKEN: 'stub-token',
          ANTHROPIC_API_KEY: 'stub-token',
          CLAUDE_ENABLE_STREAM_WATCHDOG: 'true',
          CLAUDE_STREAM_IDLE_TIMEOUT_MS: '1500',
          API_TIMEOUT_MS: '15000',
          DISABLE_TELEMETRY: '1',
          DISABLE_ERROR_REPORTING: '1',
          OTEL_SDK_DISABLED: 'true',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
      child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
      const code = await new Promise<number | null>((resolve) => {
        const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(null); }, 240_000);
        child.on('close', (c) => { clearTimeout(timer); resolve(c); });
      });

      console.log('cc exit code:', code);
      console.log('cc stdout:', stdout.trim().slice(0, 2000));
      if (stderr.trim()) console.log('cc stderr:', stderr.trim().slice(0, 2000));
      console.log('stub 收到上游请求数:', stub.requests(), '| bridge 收到非流式请求数:', state.nonStream);

      expect(state.nonStream).toBeGreaterThan(0);
      expect(stub.requests()).toBeGreaterThan(1);
      expect(stdout + stderr).not.toContain('empty or malformed response');
      expect(stdout.toLowerCase()).toContain('nonstream fallback ok');
    } finally {
      await bridge.close();
      await stub.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 300_000);
});
