import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { PiAgent } from '../index.js';
import type { AgentSessionHandle } from '../../base-agent.js';
import type { Logger } from '../../../interfaces/logger.js';
import type { AgentEvent } from '../../../types/events.js';

const binary = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../../apps/pi-bin',
  process.platform + '-' + process.arch, process.platform === 'win32' ? 'pi.exe' : 'pi');
const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };

interface ChatRequest {
  messages: Array<{ role: string; content: string | null; tool_call_id?: string }>;
}

it.skipIf(!existsSync(binary)).each([
  { prompt: 383_000, length: 35_000, outcome: 'full' },
  { prompt: 394_000, length: 30_000, outcome: 'shortened' },
  { prompt: 604_321, length: 176, outcome: 'blocked' },
])('budgets a native Chat Completions tool continuation as $outcome ($prompt input tokens)',
  async ({ prompt, length, outcome }) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-pi-budget-'));
    const home = path.join(root, 'agent');
    mkdirSync(home);
    const filename = path.join(root, 'fixture.txt');
    const fixture = 'a'.repeat(length);
    writeFileSync(filename, fixture);
    const model = 'claude-opus-5-5';
    const requests: ChatRequest[] = [];
    let nextPrompt = prompt;
    let callTool = true;
    const gateway = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      requests.push(JSON.parse(raw));
      const calling = callTool;
      callTool = false;
      const delta = calling
        ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_fixture', type: 'function',
          function: { name: 'read', arguments: JSON.stringify({ path: filename }) } }] }
        : { role: 'assistant', content: 'OK' };
      const usage = calling
        ? { prompt_tokens: nextPrompt, completion_tokens: 100, total_tokens: nextPrompt + 100,
          prompt_tokens_details: { cached_tokens: 300_000, cache_write_tokens: 12_000 } }
        : { prompt_tokens: 50, completion_tokens: 1, total_tokens: 51 };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\n'
        + 'data: ' + JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta: {},
          finish_reason: calling ? 'tool_calls' : 'stop' }], usage }) + '\n\ndata: [DONE]\n\n');
    });
    let handle: AgentSessionHandle | undefined;
    try {
      await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve));
      const address = gateway.address();
      if (!address || typeof address === 'string') throw new Error('missing loopback listener');
      const agent = new PiAgent({
        binaryPath: binary, logger,
        auth: { getState: async () => ({ authenticated: true, identity: 'fixture', authSource: 'api-key' }),
          triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
        runtimeConfig: { endpoint: 'http://127.0.0.1:0' }, resolvePiAgentHome: () => home,
        resolvePiNativeProviders: async () => ({
          providers: [{ id: 'fixture', name: 'Fixture', apiKeyEnvVar: 'CINDY_PI_KEY_FIXTURE',
            baseUrl: 'http://127.0.0.1:' + address.port + '/v1', api: 'openai-completions',
            models: [{ id: model, contextWindow: 400_000, maxTokens: 64_000 }] }],
          env: { CINDY_PI_KEY_FIXTURE: 'fixture-key' },
        }),
        preparePiExtraSpawnConfig: async () => ({ mcpEnv: { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: path.join(root, 'xdg') } }),
      });
      const config = { sessionId: 'pi-window', workingDir: root, model, providerId: 'fixture',
        permissionMode: 'bypassPermissions' as const };
      const send = async (session: AgentSessionHandle) => {
        const events: AgentEvent[] = [];
        await session.send({ type: 'user', content: 'Read fixture.txt' });
        for await (const event of session.events()) {
          events.push(event);
          if (event.type === 'done') break;
        }
        expect(events.filter(event => event.type === 'tool_result')).toHaveLength(1);
        return events;
      };
      handle = await agent.startSession(config);
      const events = await send(handle);
      const done = events.find(event => event.type === 'done');
      expect(done?.data).toMatchObject({ usage: {
        inputTokens: prompt - 312_000 + (outcome === 'blocked' ? 0 : 50),
        cacheReadTokens: 300_000, cacheCreationTokens: 12_000,
      } });
      if (outcome === 'blocked') {
        expect(done?.data).toMatchObject({ status: 'failed' });
        expect(events.find(event => event.type === 'error')?.data).toMatchObject({
          message: expect.stringContaining('399999 tokens (400000 window'),
        });
        expect(requests).toHaveLength(1);

        await handle.close();
        callTool = true;
        nextPrompt = 320_000;
        handle = await agent.startSession({ ...config, sessionId: 'pi-window-fresh' });
        const fresh = await send(handle);
        expect(fresh.at(-1)?.data).toMatchObject({ status: 'completed', result: 'OK' });
        expect(requests).toHaveLength(3);
        expect(requests[2].messages.filter(message => message.role === 'tool')).toEqual([
          expect.objectContaining({ tool_call_id: 'call_fixture', content: fixture }),
        ]);
        return;
      }
      expect(done?.data).toMatchObject({ status: 'completed', result: 'OK' });
      expect(requests).toHaveLength(2);
      const toolResults = requests[1].messages.filter(message => message.role === 'tool');
      expect(toolResults.map(message => message.tool_call_id)).toEqual(['call_fixture']);
      const content = toolResults[0].content;
      if (outcome === 'full') {
        expect(content === fixture, 'wire request keeps the complete tool result').toBe(true);
      } else {
        expect(content).toContain('[Tool output shortened');
        expect(content?.length).toBeLessThan(fixture.length);
      }
    } finally {
      await handle?.close();
      gateway.closeAllConnections();
      await new Promise<void>(resolve => gateway.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
