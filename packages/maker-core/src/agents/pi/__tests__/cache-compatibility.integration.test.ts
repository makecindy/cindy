import { deflateSync, crc32 } from 'node:zlib';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { PI_NATIVE_PROVIDER_ADAPTER_SOURCE } from '../native-provider-adapter-source.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { PiAgent, piExtraDirsPrompt } from '../index.js';
import type { AgentDeps, AgentSessionHandle } from '../../base-agent.js';
import type { AgentEvent } from '../../../types/events.js';
import type { Logger } from '../../../interfaces/logger.js';
const binary = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../../apps/pi-bin', process.platform + '-' + process.arch, process.platform === 'win32' ? 'pi.exe' : 'pi');
const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
function imageFixture(index: number) {
  const chunk = (name: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(name), data]);
    const result = Buffer.alloc(body.length + 8);
    result.writeUInt32BE(data.length);
    body.copy(result, 4);
    result.writeUInt32BE(crc32(body), body.length + 4);
    return result;
  };
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from('00000001000000010802000000', 'hex')),
    chunk('IDAT', deflateSync(Buffer.from([0, index, 100, 150]))), chunk('IEND', Buffer.alloc(0))]);
}

function responses() {
  const item = { id: 'msg_fixture', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'OK', annotations: [], logprobs: [] }] };
  const response = { id: 'resp_fixture', object: 'response', status: 'completed', model: 'fixture', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
  return [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', item_id: item.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [], logprobs: [] } },
    { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: 'OK' },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ].map((event, sequence_number) => 'event: ' + event.type + '\ndata: ' + JSON.stringify({ ...event, sequence_number }) + '\n\n').join('');
}

describe.skipIf(!existsSync(binary))('Pi cache recovery over real native RPC/HTTP', () => {
  it.each(['recover', 'transient-retry', 'ordinary-error', 'second-rejection'])('handles resumed opaque thinking over Chat Completions (%s)', async mode => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-pi-thinking-'));
    const home = path.join(root, 'agent');
    const instructions = path.join(root, 'AGENTS.md');
    const fixtureFile = path.join(root, 'fixture.txt');
    writeFileSync(fixtureFile, 'SYNTHETIC_TOOL_RESULT');
    writeFileSync(instructions, 'Fixture instructions before resume.');
    const received: any[] = [];
    const rejected = 'Copilot: messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.';
    const gateway = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const payload = JSON.parse(raw);
      received.push(payload);
      const changed = JSON.stringify(payload.messages[0]).includes('after resume');
      if (changed && (mode === 'ordinary-error' || mode === 'second-rejection'
        || JSON.stringify(payload.messages).includes('opaque-before-resume'))) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: {
          type: 'invalid_request_body',
          param: mode === 'ordinary-error' ? 'temperature' : undefined,
          message: mode === 'ordinary-error' ? 'Invalid temperature' : rejected,
        } }));
        return;
      }
      if (mode === 'transient-retry' && received.length === 4) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'temporary gateway failure' } }));
        return;
      }
      const first = received.length === 1;
      const delta = first ? { role: 'assistant', reasoning_opaque: 'opaque-before-resume',
        reasoning_content: 'Fixture reasoning', tool_calls: [{ index: 0, id: 'read_fixture', type: 'function',
          function: { name: 'read', arguments: JSON.stringify({ path: fixtureFile }) } }] }
        : { role: 'assistant', content: 'OK', reasoning_opaque: changed ? 'opaque-after-resume' : 'opaque-before-resume-2',
          reasoning_content: 'Fixture reasoning' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\n'
        + 'data: ' + JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: first ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) + '\n\ndata: [DONE]\n\n');
    });
    let handle: AgentSessionHandle | undefined;
    try {
      await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve));
      const address = gateway.address();
      if (!address || typeof address === 'string') throw new Error('missing listener');
      const agent = new PiAgent({ binaryPath: binary, logger,
        auth: { getState: async () => ({ authenticated: true, identity: 'fixture', authSource: 'api-key' }),
          triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
        runtimeConfig: { endpoint: 'http://127.0.0.1:0' }, resolvePiAgentHome: () => home,
        resolvePiNativeProviders: async () => ({ providers: [{ id: 'fixture', name: 'Fixture', api: 'openai-completions',
          baseUrl: 'http://127.0.0.1:' + address.port + '/v1', apiKeyEnvVar: 'CINDY_PI_KEY_FIXTURE',
          models: [{ id: 'claude-sonnet-5.6', reasoning: true, contextWindow: 32768, maxTokens: 100 }] }],
        env: { CINDY_PI_KEY_FIXTURE: 'fixture-key' } }),
        preparePiExtraSpawnConfig: async () => ({ mcpEnv: { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: root } }),
      });
      const config = { sessionId: 'thinking', workingDir: root, model: 'claude-sonnet-5.6',
        providerId: 'fixture', effort: 'high' as const, permissionMode: 'bypassPermissions' as const };
      const send = async (content: string) => {
        const session = handle!;
        const collect = (async () => {
          const events: AgentEvent[] = [];
          for await (const event of session.events()) {
            events.push(event);
            if (event.type === 'done') break;
          }
          return events;
        })();
        await session.send({ type: 'user', content });
        return collect;
      };
      handle = await agent.startSession(config);
      expect((await send('Read the fixture')).filter(event => event.type === 'tool_result')).toHaveLength(1);
      expect(received).toHaveLength(2);
      expect(JSON.stringify(received[1].messages)).toContain('opaque-before-resume');
      await handle.close();
      const sessions = path.join(home, 'sessions');
      const files = readdirSync(sessions, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.jsonl'));
      expect(files).toHaveLength(1);
      const transcript = path.join(sessions, files[0]);
      writeFileSync(instructions, 'Fixture instructions after resume.');
      handle = await agent.startSession({ ...config, resumeSessionId: transcript });
      const resumed = await send('Continue');
      expect(JSON.stringify(received[2].messages[0])).toContain('after resume');
      expect(JSON.stringify(received[2].messages)).toContain('opaque-before-resume-2');
      expect(resumed.filter(event => event.type === 'tool_result')).toEqual([]);
      if (mode === 'ordinary-error' || mode === 'second-rejection') {
        const text = mode === 'ordinary-error' ? 'Invalid temperature' : rejected;
        expect(resumed.find(event => event.type === 'error')?.data).toMatchObject({ sdkError: expect.stringContaining(text) });
        expect(received).toHaveLength(mode === 'ordinary-error' ? 3 : 4);
        if (mode === 'second-rejection') expect(JSON.stringify(received[3].messages)).not.toContain('opaque-before-resume');
        return;
      }
      const transient = mode === 'transient-retry';
      expect(resumed.filter(event => event.type === 'error').map(event => event.data)).toEqual(
        transient ? [expect.objectContaining({ isTerminal: false, willRetry: true, sdkError: expect.stringContaining('502:') })] : [],
      );
      expect(received).toHaveLength(transient ? 5 : 4);
      const retried = JSON.parse(JSON.stringify(received[2]));
      for (const message of retried.messages) {
        delete message.reasoning_opaque;
        delete message.reasoning_content;
      }
      expect(received[3]).toEqual(retried);
      if (transient) expect(received[4]).toEqual(retried);
      expect(JSON.stringify(received[3].messages)).toContain('SYNTHETIC_TOOL_RESULT');
      expect((await send('One more turn')).filter(event => event.type === 'error' || event.type === 'tool_result')).toEqual([]);
      expect(received).toHaveLength(transient ? 6 : 5);
      expect(JSON.stringify(received.at(-1).messages)).toContain('opaque-after-resume');
      expect(JSON.stringify(received.at(-1).messages)).not.toContain('opaque-before-resume');
      expect(readFileSync(transcript, 'utf8')).toContain('opaque-before-resume');
    } finally {
      await handle?.close();
      gateway.closeAllConnections();
      await new Promise<void>(resolve => gateway.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it('projects 13 uploads and 38 reads only on the wire and recovers a lower image limit once', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-pi-images-'));
    const home = path.join(root, 'agent');
    const files = Array.from({ length: 51 }, (_, i) => {
      const file = path.join(root, i + '.png');
      writeFileSync(file, imageFixture(i));
      return file;
    });
    const requests: string[][] = [];
    let results = 0;
    let omitted: string[] = [];
    const gateway = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      requests.push(Array.from(raw.matchAll(/data:image\/png;base64,([\w+/=]+)/g), match => match[1]));
      const n = requests.length;
      if (n === 39) {
        const messages = JSON.parse(raw).input as Array<{ content?: Array<{ text?: string }> }>;
        omitted = messages.flatMap(item => Array.isArray(item.content) ? item.content.flatMap(part => {
          const match = part.text?.match(/^Earlier image omitted\. Use read on (".*") if needed\.$/);
          return match ? [JSON.parse(match[1]) as string] : [];
        }) : []);
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: '请求中的图片数量超过上限（最多 20 张，当前 22 张）' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (n > 38) { res.end(responses()); return; }
      const item = { type: 'function_call', id: 'fc_' + n, call_id: 'call_' + n, name: 'read',
        arguments: JSON.stringify({ path: files[n + 12] }) };
      for (const event of [
        { type: 'response.created', response: { id: 'resp_' + n, output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
        { type: 'response.function_call_arguments.delta', output_index: 0, delta: item.arguments },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id: 'resp_' + n, status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 1 } } },
      ]) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
      res.end();
    });
    let handle: AgentSessionHandle | undefined;
    try {
      await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve));
      const address = gateway.address();
      if (!address || typeof address === 'string') throw new Error('missing listener');
      const agent = new PiAgent({ binaryPath: binary, logger,
        auth: { getState: async () => ({ authenticated: true, identity: 'fixture', authSource: 'api-key' }),
          triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
        runtimeConfig: { endpoint: 'http://127.0.0.1:0' }, resolvePiAgentHome: () => home,
        resolvePiNativeProviders: async () => ({ providers: [{ id: 'fixture', name: 'Fixture', api: 'openai-responses',
          baseUrl: 'http://127.0.0.1:' + address.port + '/v1', apiKeyEnvVar: 'CINDY_PI_KEY_FIXTURE',
          models: [{ id: 'fixture', requestImageBudget: 50, contextWindow: 1000000, maxTokens: 4096, input: ['text', 'image'] }] }],
          env: { CINDY_PI_KEY_FIXTURE: 'fixture-key' } }),
        preparePiExtraSpawnConfig: async () => ({ mcpEnv: { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: root } }),
      });
      const config = { sessionId: 'images', workingDir: root, model: 'fixture', providerId: 'fixture', permissionMode: 'bypassPermissions' as const };
      handle = await agent.startSession(config);
      const collect = async (session: AgentSessionHandle) => {
        for await (const event of session.events()) {
          if (event.type === 'tool_result') results++;
          if (event.type === 'error') throw new Error(JSON.stringify([event.data, requests.map(r => r.length)]));
          if (event.type === 'done') { expect(event.data).toMatchObject({ status: 'completed' }); break; }
        }
      };
      await handle.send({ type: 'user', content: [{ type: 'text', text: 'Read charts' },
        ...files.slice(0, 13).map(file => ({ type: 'image' as const, path: file }))] });
      await collect(handle);
      const all = files.map(file => readFileSync(file).toString('base64'));
      expect(requests).toHaveLength(40);
      expect(requests[37]).toEqual(all.slice(0, 50));
      expect(requests[38]).toEqual(all.slice(29));
      expect(omitted.slice(0, 13).map(file => readFileSync(file).toString('base64'))).toEqual(all.slice(0, 13));
      expect(requests[39].length).toBeLessThanOrEqual(20);
      expect(requests[39]).toEqual(all.slice(-requests[39].length));
      expect(results).toBe(38);
      await handle.close();
      const sessions = path.join(home, 'sessions');
      const transcript = path.join(sessions, readdirSync(sessions, { recursive: true, encoding: 'utf8' }).find(name => name.endsWith('.jsonl'))!);
      const history = readFileSync(transcript, 'utf8');
      for (const image of all) expect(history).toContain(image);
      handle = await agent.startSession({ ...config, resumeSessionId: transcript });
      await handle.send({ type: 'user', content: 'Continue' });
      await collect(handle);
      expect(results).toBe(38);
      expect(requests[40]).toEqual(all.slice(29));
    } finally {
      await handle?.close();
      gateway.closeAllConnections();
      await new Promise<void>(resolve => gateway.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  }, 90000);

  it.each([400, 413])('uses Vertex HTTP %i instead of the error body for image recovery', async status => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'pi-vertex-limit-'));
    const counts: number[] = [];
    const server = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      counts.push(raw.match(/"inlineData"/g)?.length ?? 0);
      if (counts.length === 1) {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'too many images: got 2, maximum 1' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'done' }] }, finishReason: 'STOP' }] }) + '\n\n');
    });
    let handle: AgentSessionHandle | undefined;
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing listener');
      const model = 'gemini-3-flash-preview';
      const agent = new PiAgent({ binaryPath: binary, logger,
        auth: { getState: async () => ({ authenticated: true, identity: 'fixture', authSource: 'api-key' }),
          triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
        runtimeConfig: { endpoint: 'http://127.0.0.1:0' }, resolvePiAgentHome: () => path.join(root, 'agent'),
        resolvePiNativeProviders: async () => ({ providers: [{ id: 'fixture', name: 'Fixture', api: 'google-vertex', recoverImageCount: true,
          baseUrl: 'http://127.0.0.1:' + address.port + '/v1', apiKeyEnvVar: 'CINDY_PI_KEY_FIXTURE',
          models: [{ id: model, contextWindow: 1000000, maxTokens: 4096, input: ['text', 'image'] }] }],
          env: { CINDY_PI_KEY_FIXTURE: 'fixture-key' } }),
        preparePiExtraSpawnConfig: async () => ({ mcpEnv: { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: root } }),
      });
      handle = await agent.startSession({ sessionId: 'images', workingDir: root, model, providerId: 'fixture' });
      await handle.send({ type: 'user', content: [{ type: 'text', text: 'Describe' }, ...[1, 2].map(i => {
        const file = path.join(root, i + '.png');
        writeFileSync(file, imageFixture(i));
        return { type: 'image' as const, path: file };
      })] });
      const errors: unknown[] = [];
      for await (const event of handle.events()) {
        if (event.type === 'error') errors.push(event.data);
        if (event.type === 'done') break;
      }
      expect(counts, JSON.stringify(errors)).toEqual(status === 400 ? [2, 1] : [2]);
      if (status === 400) expect(errors).toEqual([]);
      else expect(errors.length).toBeGreaterThan(0);
    } finally {
      await handle?.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  const smallPng = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAAAAAA6mKC9AAAADUlEQVR4nGNgGAXIAAABEAABoJMRpQAAAABJRU5ErkJggg==';
  const thresholdPng = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAQCAAAAABSayKFAAAADklEQVR4nGNgGAWjAAEAAhAAAYeJULAAAAAASUVORK5CYII=';
  it.each([
    { model: 'grok-4.7', image: smallPng, omitted: true },
    { model: 'grok-4.7', image: thresholdPng, omitted: false },
    { model: 'grok-4.6', image: smallPng, omitted: false },
  ])('keeps Grok PNG read and replay usable ($model, omitted=$omitted)', async ({ model, image, omitted }) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-grok-png-'));
    const filename = path.join(root, 'icon.png');
    writeFileSync(filename, Buffer.from(image, 'base64'));
    const home = path.join(root, 'agent');
    mkdirSync(home);
    writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ compaction: { keepRecentTokens: 32 } }));
    const requests: string[] = [];
    const server = createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      requests.push(raw);
      if (omitted && raw.includes(image)) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Image is below the minimum of 512 pixels' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (requests.length > 1) { res.end(responses()); return; }
      const item = { type: 'function_call', id: 'fc_icon', call_id: 'call_icon', name: 'read', arguments: JSON.stringify({ path: filename }) };
      for (const event of [
        { type: 'response.created', response: { id: 'resp_read', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
        { type: 'response.function_call_arguments.delta', output_index: 0, delta: item.arguments },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id: 'resp_read', status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 1 } } },
      ]) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
      res.end();
    });
    let handle: AgentSessionHandle | undefined;
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const address = server.address(); if (!address || typeof address === 'string') throw new Error('missing listener');
      const agent = new PiAgent({
        binaryPath: binary, logger,
        auth: { getState: async () => ({ authenticated: true, identity: 'fixture', authSource: 'api-key' }),
          triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
        runtimeConfig: { endpoint: 'http://127.0.0.1:0' }, resolvePiAgentHome: () => path.join(root, 'agent'),
        resolvePiNativeProviders: async () => ({ providers: [{ id: 'xai', name: 'xAI', api: 'openai-responses',
          baseUrl: 'http://127.0.0.1:' + address.port + '/v1', apiKeyEnvVar: 'CINDY_PI_KEY_FIXTURE',
          models: [{ id: model, contextWindow: 100000, maxTokens: 4096, input: ['text', 'image'] }] }],
          env: { CINDY_PI_KEY_FIXTURE: 'fixture-key' } }),
        preparePiExtraSpawnConfig: async () => ({ mcpEnv: { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: path.join(root, 'xdg') } }),
      });
      const config = { sessionId: 'grok-read', workingDir: root, model, providerId: 'xai', permissionMode: 'bypassPermissions' as const };
      handle = await agent.startSession(config);
      const send = async (content: string, retryEntry?: string) => {
        await handle!.send({ type: 'user', content }, retryEntry ? { retryTranscriptUserEntryId: retryEntry } : undefined);
        for await (const event of handle!.events()) {
          if (event.type === 'error') throw new Error(JSON.stringify(event.data));
          if (event.type === 'done') { expect(event.data).toMatchObject({ status: 'completed' }); break; }
        }
      };
      await send('Read icon.png');
      expect(requests).toHaveLength(2);
      const expected = omitted ? 'below the 512-pixel minimum' : image;
      expect(requests[1]).toContain(expected);
      if (!omitted) return;
      await handle.close();
      const sessions = path.join(root, 'agent', 'sessions');
      const files = readdirSync(sessions, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.jsonl'));
      expect(files).toHaveLength(1);
      const transcript = path.join(sessions, files[0]);
      expect(readFileSync(transcript, 'utf8')).toContain(image);
      const entries = readFileSync(transcript, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      const timestamp = new Date().toISOString();
      const failed = [
        { id: 'retry-user', parentId: entries.at(-1).id, message: { role: 'user', content: 'Continue' } },
        { id: 'failed', parentId: 'retry-user', message: { role: 'assistant', model, provider: 'xai',
          api: 'openai-responses', stopReason: 'error', errorMessage: '400', content: [] } },
      ];
      writeFileSync(transcript, failed.map(entry => JSON.stringify({ type: 'message', timestamp, ...entry })).join('\n') + '\n', { flag: 'a' });
      handle = await agent.startSession({ ...config, resumeSessionId: transcript });
      await send('Continue', 'retry-user');
      expect(requests[2]).toContain(expected);
      await send('recent context '.repeat(12000));
      const beforeCompact = requests.length;
      expect(await handle.compactSession!()).not.toMatchObject({ noop: true });
      expect(requests.length).toBeGreaterThan(beforeCompact);
      await send('Continue after compaction');
    } finally {
      await handle?.close(); server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);
  it.each([
    { rejectsMixed: true, retry502: false },
    { rejectsMixed: false, retry502: false },
    { rejectsMixed: true, retry502: true },
  ])('preserves strict unless the endpoint rejects mixing (%j)', async ({ rejectsMixed, retry502 }) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-mixed-strict-'));
    const fixtureFile = path.join(root, 'fixture.txt');
    writeFileSync(fixtureFile, 'STRICT_FIXTURE_READ');
    const received: any[] = [];
    const gateway = createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const payload = JSON.parse(raw);
      if (req.url === '/mcp') {
        if (payload.id === undefined) { res.writeHead(202); res.end(); return; }
        const result = payload.method === 'initialize'
          ? { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
          : { tools: [{ name: 'list_machines', description: 'Synthetic helper',
            inputSchema: { type: 'object', properties: {} } }] };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result })); return;
      }
      received.push(payload);
      const mixed = payload.tools.some((tool: any) => tool.function.strict === true)
        && payload.tools.some((tool: any) => tool.function.strict !== true);
      if (rejectsMixed && mixed) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'error', message: 'Cannot use strict tool with non-strict tool in the same request',
          type: 'BadRequest', param: null, code: 400 })); return;
      }
      if (retry502 && received.length === 2) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'temporary gateway failure' } })); return;
      }
      const readResult = payload.messages.find((message: any) => message.role === 'tool');
      const delta = readResult ? { role: 'assistant', content: 'OK' }
        : { role: 'assistant', tool_calls: [{ index: 0, id: 'read_fixture', type: 'function',
          function: { name: 'read', arguments: JSON.stringify({ path: fixtureFile }) } }] };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\n'
        + 'data: ' + JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: readResult ? 'stop' : 'tool_calls' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) + '\n\ndata: [DONE]\n\n');
    });
    let handle: AgentSessionHandle | undefined;
    try {
      await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve));
      const address = gateway.address(); if (!address || typeof address === 'string') throw new Error('missing listener');
      const endpoint = 'http://127.0.0.1:' + address.port;
      const agent = new PiAgent({ binaryPath: binary, logger,
        auth: { getState: async () => ({ authenticated: true, identity: 'fixture', authSource: 'api-key' }),
          triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
        runtimeConfig: { endpoint: 'http://127.0.0.1:0' }, resolvePiAgentHome: () => path.join(root, 'agent'),
        resolvePiNativeProviders: async () => ({ providers: [{ id: 'strict-fixture', name: 'Strict fixture',
          apiKeyEnvVar: 'CINDY_PI_KEY_FIXTURE', baseUrl: endpoint + '/v1', api: 'openai-completions',
          models: [{ id: 'deepseek-flash', reasoning: true, contextWindow: 32768, maxTokens: 100,
            compat: { supportsStrictMode: true, supportsStore: false } }] }], env: { CINDY_PI_KEY_FIXTURE: 'fixture-key' } }),
        preparePiExtraSpawnConfig: async () => ({ mcpEnv: { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: path.join(root, 'xdg') },
          mcpBridge: { token: 'fixture-token', servers: [{ name: 'cindy_helper', url: endpoint + '/mcp' }] } }),
      });
      handle = await agent.startSession({ sessionId: 'mixed-strict', workingDir: root, model: 'deepseek-flash',
        providerId: 'strict-fixture', effort: 'high', permissionMode: 'bypassPermissions' });
      const run = async () => {
        const events: AgentEvent[] = [];
        const done = (async () => { for await (const event of handle!.events()) {
          events.push(event); if (event.type === 'done') return;
        } })();
        await handle!.send({ type: 'user', content: 'Read the fixture and reply OK' }); await done;
        expect(events.filter(event => event.type === 'error' && (event.data as any)?.willRetry !== true)).toEqual([]);
        expect(events.find(event => event.type === 'done')?.data).toMatchObject({ status: 'completed' });
        return events;
      };
      const first = await run(); await run();
      expect(first.filter(event => event.type === 'error')).toHaveLength(retry502 ? 1 : 0);
      if (retry502) expect(first.find(event => event.type === 'error')?.data)
        .toMatchObject({ isTerminal: false, willRetry: true, sdkError: expect.stringContaining('502:') });
      expect(first.some(event => event.type === 'tool_result')).toBe(true);
      expect(received).toHaveLength(rejectsMixed ? (retry502 ? 5 : 4) : 3);
      expect(JSON.stringify(received.at(-1).messages)).toContain('STRICT_FIXTURE_READ');
      expect(received[0].tools.some((tool: any) => tool.function.strict === true)).toBe(true);
      expect(received[0].tools.some((tool: any) => tool.function.strict === false)).toBe(true);
      const toolNames = (payload: any) => payload.tools.map((tool: any) => tool.function.name);
      const initialNames = toolNames(received[0]);
      expect(initialNames).toEqual(expect.arrayContaining([
        'read', 'bash', 'edit', 'write', 'ask_user_question', 'grep', 'find', 'ls',
        'list_machines', 'cindy_mcp_list_tools', 'cindy_mcp_call_tool',
        ...(process.platform === 'win32' ? ['powershell'] : []),
      ]));
      for (const payload of received) {
        expect(toolNames(payload)).toEqual(initialNames);
        expect(payload.tools.find((tool: any) => tool.function.name === 'cindy_mcp_call_tool')
          .function.parameters.properties.args.additionalProperties).toBe(true);
      }
      if (rejectsMixed) {
        const normalized = { ...received[0], tools: received[0].tools.map((tool: any) => {
          const { strict: _strict, ...definition } = tool.function; return { ...tool, function: definition };
        }) };
        expect(received[1]).toEqual(normalized);
        expect(received.slice(1).every(payload => payload.tools.every((tool: any) => !('strict' in tool.function)))).toBe(true);
      } else expect(received.every(payload => payload.tools.some((tool: any) => tool.function.strict === true))).toBe(true);
    } finally {
      await handle?.close(); gateway.closeAllConnections();
      await new Promise<void>(resolve => gateway.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it('preserves both registration forms, model headers, class receivers and later owners', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-provider-registration-'));
    const output = path.join(root, 'result.json');
    const extension = path.join(root, 'probe.ts');
    const probe = String.raw`
import { writeFileSync } from 'node:fs';
import { envApiKeyAuth } from '@earendil-works/pi-ai';
const CINDY_HOSTED = null;
PRODUCTION_ADAPTER
export default function(pi) {
  pi.on('session_start', async (_event, ctx) => {
    const calls = [];
    let wraps = 0;
    const model = { id: 'fixture', name: 'Fixture', provider: 'fixture-provider', api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:9', reasoning: false, input: ['text'], contextWindow: 32768, maxTokens: 32,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    const handle = async function* (name, m, c, o) {
      const payload = await o.onPayload?.({ custom_serializer: name, model: m.id }, m);
      calls.push({ name, headers: o.headers, apiKey: o.apiKey, payload });
      yield { type: 'done', message: { stopReason: 'stop', content: [] } };
    };
    class OriginalProvider {
      #name;
      id = model.provider;
      name = 'Fixture';
      constructor(name) { this.#name = name; }
      get auth() { return { apiKey: envApiKeyAuth('key', ['FIXTURE_KEY']) }; }
      getModels() { void this.#name; return [model]; }
      stream(m,c,o) { return handle(this.#name + ':full',m,c,o); }
      streamSimple(m,c,o) { return handle(this.#name + ':simple',m,c,o); }
    }
    try {
      const config = { api: model.api, apiKey: 'fixture-key', baseUrl: model.baseUrl,
        headers: { 'x-provider': 'provider-header' },
        models: [{ ...model, headers: { 'x-model': 'model-header' } }],
        streamSimple: (m,c,o) => handle('config',m,c,o) };
      pi.registerProvider(model.provider, config);
      await ctx.modelRegistry.refresh({ allowNetwork: false });
      const savedConfig = ctx.modelRegistry.getRegisteredProviderConfig(model.provider);
      let installed;
      const adapter = await registerCindyNativeProviderAdapters({
        ...pi, on: (event, fn) => { if(event === 'session_start') installed = fn; },
      }, { accepts: m => m.provider === model.provider, ownRegistry() {},
        wrap: (m,o,invoke) => { wraps++; return invoke(o); } });
      await installed({},ctx);
      const run = async (simple = true) => {
        const selected = ctx.modelRegistry.find(model.provider, model.id);
        const request = await ctx.modelRegistry.runtime.prepareRequest(selected, { onPayload: p => ({ ...p, hook: true }) });
        for await (const _event of request.provider[simple ? 'streamSimple' : 'stream'](request.model, { messages: [] }, request.options)) {}
      };
      await run();
      await adapter.refresh({ nonce: 'refresh', env: {}, aliases: [] }, ctx, new Set());
      await run(false);
      const retained = ctx.modelRegistry.getRegisteredProviderConfig(model.provider) === savedConfig;
      pi.registerProvider(Object.freeze(new OriginalProvider('native')));
      await ctx.modelRegistry.refresh({ allowNetwork: false });
      await run();
      await adapter.refresh({ nonce: 'native', env: {}, aliases: [] }, ctx, new Set());
      await run(false);
      pi.registerProvider(Object.freeze(new OriginalProvider('later')));
      await adapter.refresh({ nonce: 'next', env: {}, aliases: [] }, ctx, new Set());
      await run();
      const later = ctx.modelRegistry.getRegisteredNativeProvider(model.provider).name === 'Fixture';
      pi.unregisterProvider(model.provider);
      await adapter.refresh({ nonce: 'removed', env: {}, aliases: [] }, ctx, new Set());
      const removed = !ctx.modelRegistry.getRegisteredNativeProvider(model.provider)
        && !ctx.modelRegistry.getRegisteredProviderConfig(model.provider);
      writeFileSync(process.env.FIXTURE_OUTPUT, JSON.stringify({ calls, wraps, retained, later, removed }));
      process.exit(0);
    } catch(error) { writeFileSync(process.env.FIXTURE_OUTPUT, JSON.stringify({ error: String(error), stack: error.stack })); process.exit(1); }
  });
}
`;
    try {
      writeFileSync(extension, probe.replace('PRODUCTION_ADAPTER', PI_NATIVE_PROVIDER_ADAPTER_SOURCE));
      const child = spawnSync(binary, ['--mode', 'rpc', '--no-extensions', '-e', extension, '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-tools'], {
        cwd: root, input: '', timeout: 20000, encoding: 'utf8',
        env: { ...process.env, HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: root, PI_OFFLINE: '1',
          PI_SKIP_VERSION_CHECK: '1', CINDY_PI_NATIVE_PROVIDER_ADAPTERS: '[]', FIXTURE_KEY: 'fixture-key', FIXTURE_OUTPUT: output },
      });
      const result = existsSync(output) ? JSON.parse(readFileSync(output, 'utf8')) : { stderr: child.stderr, error: child.error?.message };
      expect({ status: child.status, error: result.error }).toEqual({ status: 0, error: undefined });
      expect(result).toMatchObject({ retained: true, later: true, removed: true, wraps: 5 });
      expect(result.calls.map((call: any) => call.name)).toEqual(['config', 'config', 'native:simple', 'native:full', 'later:simple']);
      for (const call of result.calls) {
        expect(call.apiKey).toBe('fixture-key');
        expect(call.payload).toEqual({ custom_serializer: call.name, model: 'fixture', hook: true });
      }
      for (const call of result.calls.slice(0,2)) expect(call.headers).toMatchObject({ 'x-provider': 'provider-header', 'x-model': 'model-header' });
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 30000);

  it('retries a failed input in a native transcript larger than 16 MiB', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-pi-retry-'));
    const transcript = path.join(root, 'retry.jsonl');
    const timestamp = new Date().toISOString();
    const input = 'Retry this once';
    const entries = [
      { type: 'session', version: 3, id: 'retry-session', cwd: root },
      { type: 'custom', id: 'parent', parentId: null, customType: 'fixture', data: null },
      ...Array.from({ length: 16 }, (_, i) => ({
        type: 'message', id: 'other-' + i, parentId: i ? 'other-' + (i - 1) : 'parent',
        message: { role: 'toolResult', toolName: 'fixture', toolCallId: 'old-' + i,
          content: [{ type: 'text', text: 'x'.repeat(1024 * 1024) }] },
      })),
      { type: 'message', id: 'accepted', parentId: 'parent', message: { role: 'user', content: input } },
      { type: 'message', id: 'failed', parentId: 'accepted', message: { role: 'assistant',
        api: 'openai-responses', provider: 'fixture', model: 'fixture', content: [], stopReason: 'error', errorMessage: '400' } },
    ];
    writeFileSync(transcript, entries.map(entry => JSON.stringify({ timestamp, ...entry })).join('\n') + '\n');
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(responses());
    });
    let handle: AgentSessionHandle | undefined;
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing listener');
      const agent = new PiAgent({
        binaryPath: binary, logger,
        auth: { getState: async () => ({ authenticated: true, identity: 'fixture', authSource: 'api-key' }), triggerLogin: async () => ({ authenticated: true }),
          logout: async () => {}, getAuthEnv: async () => ({}) },
        runtimeConfig: { endpoint: 'http://127.0.0.1:0' },
        resolvePiAgentHome: () => path.join(root, 'agent'),
        resolvePiNativeProviders: async () => ({ providers: [{ id: 'fixture', sourceProviderId: 'fixture', name: 'Fixture',
          apiKeyEnvVar: 'CINDY_PI_KEY_FIXTURE', baseUrl: 'http://127.0.0.1:' + address.port + '/v1', api: 'openai-responses',
          models: [{ id: 'fixture', contextWindow: 32768, maxTokens: 100 }] }], env: { CINDY_PI_KEY_FIXTURE: 'fixture-key' } }),
        preparePiExtraSpawnConfig: async () => ({ mcpEnv: { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: path.join(root, 'xdg') } }),
      });
      handle = await agent.startSession({ sessionId: 'retry', resumeSessionId: transcript, workingDir: root,
        model: 'fixture', providerId: 'fixture' });
      await handle.send({ type: 'user', content: input }, { retryTranscriptUserEntryId: 'accepted' });
      for await (const event of handle.events()) {
        if (event.type === 'error') throw new Error(JSON.stringify(event));
        if (event.type === 'done') break;
      }
      expect(requests).toBe(1);
      const history = readFileSync(transcript, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      const users = history.filter(entry => entry.message?.role === 'user');
      expect(users).toHaveLength(2);
      const ancestors: string[] = [];
      let parent = users[1].parentId;
      for (const entry of history.slice().reverse()) {
        if (entry.id !== parent) continue;
        ancestors.push(parent);
        parent = entry.parentId;
      }
      expect(ancestors).toContain('parent');
      expect(ancestors).not.toContain('accepted');
      expect(history.find(entry => entry.id === 'failed')?.parentId).toBe('accepted');
      await expect(handle.send({ type: 'user', content: input }, { retryTranscriptUserEntryId: users[1].id }))
        .rejects.toThrow('Pi retry would discard output or session state');
      expect(requests).toBe(1);
    } finally {
      await handle?.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it('merges learning from two official Pi processes sharing one execution-side store', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-cache-concurrent-'));
    const storeFile = path.join(root, 'compat.json');
    const handles: AgentSessionHandle[] = [];
    const successful: Array<() => void> = [];
    const requests = new Map<string, number>();
    const gateway = createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const payload = JSON.parse(raw);
      const route = req.url!;
      requests.set(route, (requests.get(route) ?? 0) + 1);
      if ('prompt_cache_key' in payload || 'prompt_cache_retention' in payload) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'opaque refusal', type: 'invalid_request_error' } }));
        return;
      }
      successful.push(() => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(responses()); });
      if (successful.length === 2) for (const finish of successful) finish();
    });
    try {
      await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve));
      const address = gateway.address(); if (!address || typeof address === 'string') throw new Error('missing listener');
      await Promise.all(['a', 'b'].map(async id => {
        const workingDir = path.join(root, 'work-' + id); mkdirSync(workingDir);
        const deps: AgentDeps = {
          binaryPath: binary, logger,
          auth: { getState: async () => ({ authenticated: true, identity: 'fixture', authSource: 'api-key' }), triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
          runtimeConfig: { endpoint: 'http://127.0.0.1:0' },
          resolvePiAgentHome: () => path.join(root, 'agent-' + id),
          resolvePiNativeCompatStorePath: () => storeFile,
          resolvePiNativeProviders: async () => ({ providers: [{ id, sourceProviderId: id, name: id,
            apiKeyEnvVar: 'CINDY_PI_KEY_FIXTURE', baseUrl: 'http://127.0.0.1:' + address.port + '/' + id + '/api.openai.com/v1',
            api: 'openai-responses', models: [{ id: 'fixture', contextWindow: 32768, maxTokens: 100 }] }],
            env: { CINDY_PI_KEY_FIXTURE: 'fixture-key' } }),
          preparePiExtraSpawnConfig: async () => ({ mcpEnv: { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: path.join(root, 'xdg') } }),
        };
        const handle = await new PiAgent(deps).startSession({ workingDir, sessionId: id,
          model: 'fixture', providerId: id, permissionMode: 'bypassPermissions' });
        handles.push(handle);
        const events: AgentEvent[] = [];
        const finish = (async () => { for await (const event of handle.events()) { events.push(event); if (event.type === 'done') break; } })();
        await handle.send({ type: 'user', content: 'Reply OK' });
        await finish;
        expect(events.filter(event => event.type === 'done')).toHaveLength(1);
        expect(events.some(event => event.type === 'error')).toBe(false);
      }));
      await vi.waitFor(() => expect(Object.keys(JSON.parse(readFileSync(storeFile, 'utf8')).routes)).toHaveLength(2));
      const routes = JSON.parse(readFileSync(storeFile, 'utf8')).routes;
      expect(Object.keys(routes).map(key => JSON.parse(key)[0]).sort()).toEqual(['a', 'b']);
      expect([...requests.values()]).toEqual([2, 2]);
    } finally {
      gateway.closeAllConnections();
      await Promise.all(handles.map(handle => handle.close()));
      await new Promise<void>(resolve => gateway.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  it.each(['openai-completions', 'openai-responses'].flatMap(api => [
    { api, mode: 'opaque', rejection: { error: { message: 'opaque refusal', type: 'invalid_request_error', param: null } } },
    { api, mode: 'explicit', rejection: { message: '未知请求字段：prompt_cache_retention', type: 'invalid_request_error' } },
    { api, mode: 'explicit-empty', rejection: { message: 'Validation: Unsupported parameter(s): `prompt_cache_retention`', type: 'invalid_request_error', param: '', code: 'invalid_request_error' } },
    { api, mode: 'always-fails', rejection: { message: 'Validation: Unsupported parameter(s): prompt_cache_key', type: 'invalid_request_error' } },
    { api, mode: 'always-fails-empty', rejection: { message: 'Validation: Unsupported parameter(s): `prompt_cache_retention`', type: 'invalid_request_error', param: '', code: 'invalid_request_error' } },
    { api, mode: 'supported', rejection: {} },
    { api, mode: 'queued', rejection: { error: { message: 'opaque refusal', type: 'invalid_request_error' } } },
    { api, mode: 'steer', rejection: { error: { message: 'opaque refusal', type: 'invalid_request_error' } } },
    { api, mode: 'mixed', rejection: { error: { message: 'opaque refusal', type: 'invalid_request_error' } } },
    ...(api === 'openai-completions' ? [{ api, mode: 'directory-order', rejection: {} }] : []),
  ]))('preserves bounded recovery and native caching: $api / $mode', async ({ api, mode, rejection }) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-cache-integration-'));
    const received: Array<Record<string, unknown>> = [];
    const directoryOrder = mode === 'directory-order';
    let rejectCache = mode !== 'supported' && !directoryOrder;
    let persistentFailure = mode.startsWith('always-fails');
    let firstArrived!: () => void;
    const firstRequest = new Promise<void>(resolve => { firstArrived = resolve; });
    let releaseFirst!: () => void;
    const firstReleased = new Promise<void>(resolve => { releaseFirst = resolve; });
    const gateway = createServer(async (req, res) => {
      expect(req.headers.authorization).toBe('Bearer fixture-key');
      let body = ''; for await (const chunk of req) body += chunk;
      const data = JSON.parse(body); received.push(data);
      const held = (directoryOrder || ['queued', 'steer', 'mixed'].includes(mode)) && received.length === 1;
      if (held) { firstArrived(); await firstReleased; }
      const successfulSteer = mode === 'mixed' && received.length === 2;
      if (!held && !successfulSteer && (persistentFailure || rejectCache && ('prompt_cache_key' in data || 'prompt_cache_retention' in data))) {
        res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify(rejection)); return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(api === 'openai-responses' ? responses() : 'data: ' + JSON.stringify({ id: 'one', choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null }] }) + '\n\n'
        + 'data: ' + JSON.stringify({ id: 'one', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) + '\n\n' + 'data: [DONE]\n\n');
    });
    let handle: AgentSessionHandle | undefined;
    try {
      await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve));
      const address = gateway.address(); if (!address || typeof address === 'string') throw new Error('missing loopback listener');
      let endpoint = 'http://127.0.0.1:' + address.port + '/api.openai.com/v1';
      const storeFile = path.join(root, 'compat.json');
      const deps: AgentDeps = {
        binaryPath: binary, logger,
        auth: { getState: async () => ({ authenticated: true, identity: 'fixture', authSource: 'api-key' }), triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
        runtimeConfig: { endpoint: 'http://127.0.0.1:0' },
        resolvePiAgentHome: () => path.join(root, 'agent'),
        resolvePiNativeCompatStorePath: () => storeFile,
        resolvePiNativeProviders: async () => ({ providers: [{ id: 'strict', sourceProviderId: 'strict', name: 'Strict fixture', apiKeyEnvVar: 'CINDY_PI_KEY_FIXTURE', baseUrl: endpoint, api: api as 'openai-completions' | 'openai-responses', modelIdAliases: { 'fixture-alias': 'fixture-public' }, models: [{ id: 'fixture-public', wireId: 'fixture', api: api as 'openai-completions' | 'openai-responses', contextWindow: 32768, maxTokens: 100 }] }], env: { CINDY_PI_KEY_FIXTURE: 'fixture-key' } }),
        preparePiExtraSpawnConfig: async () => ({ mcpEnv: { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: path.join(root, 'xdg') } }),
      };
      const workingDir = path.join(root, 'work'); mkdirSync(workingDir);
      const opts = { workingDir, model: 'fixture-alias', providerId: 'strict', permissionMode: 'bypassPermissions' as const };
      const grant = path.join(root, 'A');
      const run = async (content = 'Reply OK') => {
        const events: AgentEvent[] = [];
        const finish = (async () => { for await (const event of handle!.events()) { events.push(event); if (event.type === 'done') break; } })();
        await handle!.send({ type: 'user', content });
        if ((directoryOrder || ['queued', 'steer', 'mixed'].includes(mode)) && received.length <= 1) {
          await firstRequest;
          if (directoryOrder) { mkdirSync(grant); await handle!.setExtraDirs!([grant]); }
          if (mode !== 'steer') await handle!.send({ type: 'user', content: 'Reply OK to the queued message' });
          if (directoryOrder) await handle!.setExtraDirs!([]);
          if (mode !== 'queued') await handle!.steer({ type: 'user', content: 'Reply OK to the inserted steer' });
          releaseFirst();
        }
        await finish; return events;
      };
      const agent = new PiAgent(deps);
      handle = await agent.startSession({ ...opts, sessionId: 'first' });
      const first = await run();
      if (directoryOrder) {
        for (const events of [first, await run('Ordinary one'), await run('Ordinary two')]) {
          expect(events.some(event => event.type === 'error')).toBe(false);
        }
        const full = piExtraDirsPrompt([], [], undefined, true) + '\n\n';
        const cleared = 'The following extra directory grants replace all earlier extra directory grants.\n\n' + full;
        const users = received.map(payload => (payload.messages as { role: string; content: { type: string; text: string }[] }[])
          .filter(message => message.role === 'user').map(message => message.content));
        expect(JSON.stringify(received[0])).toContain('No extra folder grant is needed');
        const order = ['Reply OK', cleared + 'Reply OK to the inserted steer', expect.stringContaining('- ' + grant), cleared + 'Ordinary one', 'Ordinary two'];
        const turns = order.map(text => [
          { type: 'text', text },
          { type: 'text', text: expect.stringMatching(/^Current local time at the start of this turn: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/) },
        ]);
        expect(users).toEqual(turns.map((_, index) => turns.slice(0, index + 1)));
        expect(users[2][2][0].text).toMatch(/<\/cindy-extra-reference-directories>\n\nReply OK to the queued message$/);
        return;
      }
      expect(received).toHaveLength(mode === 'supported' ? 1 : mode === 'queued' ? 3 : mode === 'mixed' ? 4 : 2);
      expect(received[0]).toHaveProperty('prompt_cache_key');
      expect(received[0]).toHaveProperty('prompt_cache_retention', '24h');
      if (mode !== 'supported' && mode !== 'steer') {
        const original = mode === 'queued' ? 1 : mode === 'mixed' ? 2 : 0;
        expect(received[original]).toHaveProperty('prompt_cache_retention', '24h');
        const { prompt_cache_key: _key, prompt_cache_retention: _retention, ...without } = received[original];
        expect(received[original + 1]).toEqual(without);
      }
      expect(first.filter(e => e.type === 'done')).toHaveLength(1);
      const sessions = path.join(root, 'agent', 'sessions');
      const transcripts = readdirSync(sessions, { recursive: true }).map(name => path.join(sessions, name.toString())).filter(name => name.endsWith('.jsonl'));
      const entries = transcripts.flatMap(name => readFileSync(name, 'utf8').trim().split('\n').map(line => JSON.parse(line)));
      const userInputs = mode === 'mixed' ? 3 : ['queued', 'steer'].includes(mode) ? 2 : 1;
      expect(entries.filter(entry => entry.type === 'message' && entry.message?.role === 'user')).toHaveLength(userInputs);
      expect(entries.filter(entry => entry.type === 'message' && entry.message?.role === 'assistant')).toHaveLength(userInputs);
      if (mode.startsWith('always-fails') || mode === 'steer') {
        expect(first.filter(e => e.type === 'error')).toHaveLength(1);
        expect(first.find(e => e.type === 'error')?.data).toMatchObject({ piCacheRecoveryHandled: true });
        expect(existsSync(storeFile)).toBe(false);
        persistentFailure = false; rejectCache = false;
        await run(); expect(received).toHaveLength(3);
        expect(received[2]).toHaveProperty('prompt_cache_key');
        return;
      }
      expect(first.some(e => e.type === 'error')).toBe(false);
      expect(first.find(e => e.type === 'done')?.data).toMatchObject({ result: 'OK' });
      if (mode === 'supported') { expect(existsSync(storeFile)).toBe(false); return; }
      const store = JSON.parse(readFileSync(storeFile, 'utf8'));
      const records = Object.values(store.routes) as Array<{ learnedAt: number; expiresAt: number; evidence: string }>;
      expect(records).toHaveLength(1);
      expect(records[0].evidence).toBe(mode.startsWith('explicit') ? 'explicit' : 'opaque');
      expect(records[0].expiresAt - records[0].learnedAt).toBe((mode.startsWith('explicit') ? 7 : 1) * 86400000);
      expect(readFileSync(storeFile, 'utf8')).not.toContain(endpoint);
      if (mode === 'queued' || mode === 'mixed') return;
      await handle.close(); handle = await agent.startSession({ ...opts, sessionId: 'learned' });
      await run(); expect(received).toHaveLength(3); expect(received[2]).not.toHaveProperty('prompt_cache_key');
      expect(received[2]).not.toHaveProperty('prompt_cache_retention');
      records[0].expiresAt = Date.now() - 1;
      writeFileSync(storeFile, JSON.stringify(store)); rejectCache = false;
      await run(); expect(received).toHaveLength(4); expect(received[3]).toHaveProperty('prompt_cache_key');
      await handle.close(); endpoint += '/other';
      handle = await agent.startSession({ ...opts, sessionId: 'other-route' });
      await run(); expect(received[4]).toHaveProperty('prompt_cache_retention', '24h');
    } finally {
      releaseFirst();
      await handle?.close(); gateway.closeAllConnections();
      await new Promise<void>(resolve => gateway.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);
});
