import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { AcpLineDecoder, type AcpLineTransport } from './line-transport.js';
import { openAcpSession } from './session.js';

it('routes a restricted ACP subprocess through the task HTTP tool and closes it on a foreign call', async ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), 'acp-restricted-'));
  const model = join(root, 'model');
  const task = join(root, 'task');
  const home = join(root, 'home');
  const storageDirectory = join(root, 'state');
  const authorization = 'Bearer ' + randomUUID();
  const calls: unknown[] = [];
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== authorization) {
      response.writeHead(401).end();
      return;
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    const call = JSON.parse(body);
    calls.push({ url: request.url, method: request.method, call });
    const args = call.params?.arguments;
    if (request.method !== 'POST' || request.url !== '/mcp/cindy_exec' || call.method !== 'tools/call'
      || call.params?.name !== 'Read' || args?.file_path !== 'marker' || Object.keys(args).length !== 1) {
      response.writeHead(400).end();
      return;
    }
    const text = readFileSync(join(task, args.file_path), 'utf8');
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: { content: [{ type: 'text', text }] } }));
  });
  onTestFinished(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  for (const path of [model, task, home, storageDirectory]) mkdirSync(path);
  writeFileSync(join(model, 'marker'), 'model-only');
  writeFileSync(join(task, 'marker'), 'task-only');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test HTTP address');
  const url = `http://127.0.0.1:${address.port}/mcp/cindy_exec`;
  const fixture = fileURLToPath(new URL('./fixtures/host-tools-only.mjs', import.meta.url));
  const child = spawn(process.execPath, [fixture], {
    windowsHide: true, cwd: model,
    env: { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home },
  });
  const exited = once(child, 'close');
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  const transport: AcpLineTransport = {
    write(line) { child.stdin.write(line + '\n'); },
    onLine(listener) {
      const decoder = new AcpLineDecoder(listener);
      const push = (chunk: Buffer) => decoder.push(chunk);
      child.stdout.on('data', push);
      return () => child.stdout.off('data', push);
    },
    onClose(listener) {
      const close = () => listener({ reason: 'peer-exited' });
      child.on('close', close);
      return () => child.off('close', close);
    },
    async close() {
      child.stdin.end();
      await exited;
    },
  };
  const mcp = { type: 'http' as const, name: 'cindy_exec', url, headers: [{ name: 'Authorization', value: authorization }] };
  const session = await openAcpSession({
    transport, cwd: model, clientInfo: { name: 'cindy', version: 'test' },
    hostToolsOnly: { mcpName: mcp.name, storageDirectory }, mcpServers: [mcp],
  });
  await session.send({ type: 'user', content: 'Read marker' });
  const events = [];
  for await (const event of session.events()) {
    events.push(event);
    if (event.type === 'done') await session.send({ type: 'user', content: 'Report a foreign tool' });
  }
  expect(events.filter(event => event.type === 'done')).toHaveLength(1);
  expect(JSON.stringify(events)).toContain('ACP_HOST_TOOLS_ONLY_VIOLATION');
  expect(await exited).toEqual([0, null]);
  const state = JSON.parse(readFileSync(join(storageDirectory, 'session.json'), 'utf8'));
  expect(state).toEqual({ pid: child.pid, cwd: realpathSync(model), home, servers: [{ name: mcp.name, type: mcp.type, url }] });
  expect(calls).toEqual([{
    url: '/mcp/cindy_exec', method: 'POST',
    call: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'Read', arguments: { file_path: 'marker' } } },
  }]);
  expect(readFileSync(join(storageDirectory, 'receipt'), 'utf8')).toBe('task-only');
  expect(readdirSync(home)).toEqual([]);
  expect(readdirSync(model)).toEqual(['marker']);
});
