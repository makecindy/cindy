import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import type { CodexCommandGateBinding } from '@cindy/maker-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createCodexCommandGate } from '../codex-command-gate';
import { createCommandConcurrencyGate, type CommandConcurrencyGate } from '../command-concurrency-gate';

const REPO = path.resolve(__dirname, '../../../../../..');
const CODEX = path.join(REPO, 'apps', 'codex-package-bin', `${process.platform}-${process.arch}`, 'bin', 'codex');
const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };

interface AppServerMessage {
  id?: number;
  method?: string;
  result?: { thread?: { id: string }; data?: Array<{ hooks: Array<{ source: string; trustStatus: string }> }> };
  params?: { item?: { id: string; type: string }; turn?: { id: string } };
}

describe.skipIf(!fs.existsSync(CODEX) || process.platform === 'win32')('commands of a local Codex app-server', () => {
  let root: string;
  let gate: CommandConcurrencyGate;
  let adapter: ReturnType<typeof createCodexCommandGate>;
  let binding: CodexCommandGateBinding;
  let model: Server;
  let codex: ChildProcess;
  let script: string;
  let messages: AppServerMessage[];
  let nextId: number;

  const lines = () => (fs.existsSync(path.join(root, 'log.txt')) ? fs.readFileSync(path.join(root, 'log.txt'), 'utf8').trim().split('\n') : []);
  const finish = (name: string) => fs.writeFileSync(path.join(root, `finish-${name}`), '');
  const call = async (method: string, params: unknown) => {
    const id = nextId += 1;
    codex.stdin!.write(`${JSON.stringify({ id, method, params })}\n`);
    await expect.poll(() => messages.some((item) => item.id === id), { timeout: 10_000 }).toBe(true);
    return messages.find((item) => item.id === id)!.result!;
  };

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-codex-gate-')));
    fs.writeFileSync(path.join(root, 'work.sh'), [
      'echo "start $1" >> log.txt', 'while [ ! -f "finish-$1" ]; do sleep 0.05; done', 'echo "end $1" >> log.txt', '',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'config.toml'), '');
    gate = createCommandConcurrencyGate({ readMaxConcurrent: () => 1, log });
    adapter = createCodexCommandGate({ gate: () => gate, log });
    binding = (await adapter.bindAppServer())!;
    messages = [];
    nextId = 0;
    let requests = 0;
    model = createServer((request, response) => {
      request.resume().once('end', () => {
        if (!request.url!.includes('responses')) { response.end('{"data":[],"models":[]}'); return; }
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        const emit = (type: string, fields: object) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
        const first = requests === 0;
        requests += 1;
        emit('response.created', { response: { id: `r${requests}` } });
        emit('response.output_item.done', { output_index: 0, item: first
          ? { type: 'custom_tool_call', id: 'f1', call_id: 'c1', name: 'exec', input: script }
          : { type: 'message', role: 'assistant', id: 'm1', content: [{ type: 'output_text', text: 'done' }] } });
        emit('response.completed', { response: { id: `r${requests}`, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
        response.end();
      });
    });
    await new Promise<void>((resolve) => { model.listen(0, '127.0.0.1', resolve); });
    codex = spawn(CODEX, [
      'app-server', '-c', `model_providers.p={name="p",base_url="http://127.0.0.1:${(model.address() as AddressInfo).port}/v1",wire_api="responses"}`,
      '-c', 'model_provider="p"', '-c', 'model="gpt-5"', '-c', 'features.code_mode=true', '-c', 'features.code_mode_only=true',
      ...binding.extraArgs,
    ], { cwd: root, env: { PATH: process.env.PATH, HOME: root, CODEX_HOME: root, ...binding.env }, stdio: ['pipe', 'pipe', 'ignore'] });
    let buffer = '';
    codex.stdout!.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const message = JSON.parse(buffer.slice(0, end)) as AppServerMessage;
        buffer = buffer.slice(end + 1);
        messages.push(message);
        if (message.params?.item?.type !== 'commandExecution') continue;
        if (message.method === 'item/started') binding.commandStarted(message.params.item.id);
        if (message.method === 'item/completed') binding.commandEnded(message.params.item.id);
      }
    });
    await call('initialize', { clientInfo: { name: 'cindy-test', version: '1' }, capabilities: { experimentalApi: true } });
  }, 30_000);

  afterEach(async () => {
    for (const name of ['a', 'b']) finish(name);
    codex.kill('SIGKILL');
    adapter.close();
    await new Promise((resolve) => { model.close(resolve); model.closeAllConnections(); });
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const startTurn = async (commands: string[]) => {
    script = `const r = await Promise.all([${commands.map((cmd) => `tools.exec_command({cmd: ${JSON.stringify(cmd)}, yield_time_ms: 300})`).join(', ')}]); text(r.length);`;
    const { thread } = await call('thread/start', { cwd: root, approvalPolicy: 'never', sandbox: 'danger-full-access' });
    await call('turn/start', { threadId: thread!.id, input: [{ type: 'text', text: 'go' }] });
    return thread!.id;
  };

  it('trusts only the hook Cindy adds', async () => {
    fs.writeFileSync(path.join(root, 'config.toml'), '[[hooks.PreToolUse]]\nmatcher = ""\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "true"\n');
    const { data } = await call('hooks/list', { cwds: [root] });
    expect(data![0]!.hooks.map((hook) => [hook.source, hook.trustStatus]).sort())
      .toEqual([['sessionFlags', 'trusted'], ['user', 'untrusted']]);
  }, 30_000);

  it('runs heavy commands one after another and frees the slot only when each one really ends', async () => {
    await startTurn(['sh work.sh a', 'sh work.sh b', 'echo light >> light.txt']);
    await expect.poll(() => lines().length, { timeout: 10_000 }).toBe(1);
    await expect.poll(() => fs.existsSync(path.join(root, 'light.txt')), { timeout: 10_000 }).toBe(true);
    await expect.poll(() => gate.snapshot(), { timeout: 10_000 }).toEqual({ running: 1, queued: 1 });
    const first = lines()[0]!.split(' ')[1]!;
    const second = first === 'a' ? 'b' : 'a';
    finish(first);
    await expect.poll(lines, { timeout: 10_000 }).toEqual([`start ${first}`, `end ${first}`, `start ${second}`]);
    finish(second);
    await expect.poll(() => gate.snapshot(), { timeout: 10_000 }).toEqual({ running: 0, queued: 0 });
    expect(lines()).toHaveLength(4);
  }, 45_000);

  it('drops a queued command when the turn is stopped', async () => {
    await gate.acquire({ toolUseId: 'other', sessionId: 'other', heavy: true });
    const threadId = await startTurn(['sh work.sh a']);
    await expect.poll(() => gate.snapshot().queued, { timeout: 10_000 }).toBe(1);
    const turnId = messages.find((item) => item.method === 'turn/started')!.params!.turn!.id;
    await call('turn/interrupt', { threadId, turnId });
    await expect.poll(() => gate.snapshot(), { timeout: 10_000 }).toEqual({ running: 1, queued: 0 });
    gate.release('other', 'done');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(lines()).toEqual([]);
  }, 30_000);
});
