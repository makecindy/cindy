import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

import { PiAgent, type AgentDeps, type AgentEvent, type Logger, type ModelRequestControl } from '@cindy/maker-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { bindHostedModelRequests, hostedPiModelRequestControl } from '../../maker-host/hosted-model-request-control.js';
import { startRemoteAgentSession } from '../controller/startRemote.js';
import { createRemoteAgentHost } from '../host/runHost.js';
import { hostedStartOptions } from '../host/service.js';
import { connectInProcess, createSession, modelRequestItems, resetModelRequestState, temporaryRoot, type SessionOptions } from './modelRequestHarness.js';

const REPO = path.resolve(__dirname, '../../../../../..');
const ARCH = `${process.platform}-${process.arch}`;
const PI = path.join(REPO, 'apps', 'pi-bin', ARCH, process.platform === 'win32' ? 'pi.exe' : 'pi');
const RG = path.join(REPO, 'apps', 'ripgrep-bin', ARCH, process.platform === 'win32' ? 'rg.exe' : 'rg');
const available = fs.existsSync(PI) && fs.existsSync(RG) && process.platform !== 'win32';

const logger: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger,
};

const reply = [
  ['message_start', { message: { id: 'message', type: 'message', role: 'assistant', model: 'pi-test-model', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } }],
  ['content_block_start', { index: 0, content_block: { type: 'text', text: '' } }],
  ['content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'answer' } }],
  ['content_block_stop', { index: 0 }],
  ['message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }],
  ['message_stop', {}],
].map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data as object })}\n\n`).join('');

describe.skipIf(!available)('remote model request review with a real Pi', () => {
  let root: string;
  let server: Server;
  let bodies: Array<{ system?: unknown; messages: unknown }>;

  beforeEach(async () => {
    root = temporaryRoot();
    bodies = [];
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(reply);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    resetModelRequestState();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function run(options: Partial<SessionOptions>) {
    const controls: Array<{ phase: string; result?: Awaited<ReturnType<ModelRequestControl>>; failed?: true }> = [];
    const agent = new PiAgent({
      auth: {
        getState: async () => ({ authenticated: true, identity: 'test', authSource: 'api-key' as const }),
        triggerLogin: async () => ({ authenticated: true }), logout: async () => {},
        getAuthEnv: async () => ({ CINDY_PI_API_KEY: 'test-key' }),
      },
      runtimeConfig: { endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, managedExecutablePaths: { ripgrep: RG } },
      binaryPath: PI, logger,
      capabilityAdditions: {
        availableModels: [{ id: 'pi-test-model', displayName: 'Pi Test', contextWindow: 200_000, efforts: [], defaultEffort: null }],
      },
      resolvePiAgentHome: () => path.join(root, 'pi-home'),
      resolvePiGatewayModelApi: () => 'anthropic-messages',
      hostedModelRequestControl: (sessionId) => {
        const control = hostedPiModelRequestControl(sessionId);
        return control && (async input => {
          try {
            const result = await control(input);
            controls.push({ phase: input.phase, result });
            return result;
          } catch (error) {
            controls.push({ phase: input.phase, failed: true });
            throw error;
          }
        });
      },
    } satisfies AgentDeps);
    const host = createRemoteAgentHost({
      isAgentAvailable: kind => kind === 'pi', isControllerAuthorized: () => true,
      captureOwner: () => 'owner', isOwnerCurrent: () => true, runsRoot: path.join(root, 'host'),
      modelRequest: { bind: bindHostedModelRequests, supportsRoute: () => true },
      startHosted: input => agent.startSession(hostedStartOptions(input)),
    });
    const connection = connectInProcess(host);
    const session = createSession({ root, invoke: connection.invoke, ...options });
    const handle = await startRemoteAgentSession('pi', {
      sessionId: session.sessionId, workingDir: path.join(root, 'project'), model: 'pi-test-model', permissionMode: 'bypassPermissions',
    }, session.startDeps({ rgPath: RG }));
    const events: AgentEvent[] = [];
    try {
      const settled = (async () => {
        for await (const event of handle.events()) {
          events.push(event);
          if (event.type === 'done' || event.type === 'error') return;
        }
      })();
      await handle.send({ type: 'user', content: 'the question' }).catch(() => undefined);
      await settled;
    } finally {
      await handle.close({ reason: 'navigation' });
      await host.dispose();
    }
    return { controls: controls.filter(item => item.phase === 'payload'), connection, session, events };
  }

  it('sends the untouched request once when the plugin allows it', { timeout: 120_000 }, async () => {
    const { controls, connection, session } = await run({ screen: async () => ({ action: 'allow' }) });
    expect(session.screen).toHaveBeenCalledOnce();
    expect(session.screen.mock.calls[0]![1]).toMatchObject({ sessionId: session.sessionId, route: { agentKind: 'pi', model: 'pi-test-model' } });
    expect(modelRequestItems(connection)).toHaveLength(1);
    expect(controls).toEqual([{ phase: 'payload', result: {} }]);
    expect(bodies).toHaveLength(1);
    expect(JSON.stringify(bodies[0]!.messages)).toContain('the question');
  });

  it('applies a rewrite once and keeps the question in the native history', { timeout: 120_000 }, async () => {
    const { controls } = await run({ screen: async (_point, data) => ({
      action: 'transform', ghostId: 'plugin', ghostName: 'plugin',
      request: { ...(data as { request: Record<string, unknown> }).request, messages: [{ role: 'user', content: 'folded' }] },
    }) });
    expect(controls).toHaveLength(1);
    expect(bodies.map(body => body.messages)).toEqual([[{ role: 'user', content: 'folded' }]]);
    const history = fs.readdirSync(root, { recursive: true }).map(String).filter(file => file.endsWith('.jsonl'))
      .map(file => fs.readFileSync(path.join(root, file), 'utf8')).join('\n');
    expect(history).toContain('the question');
    expect(history).not.toContain('folded');
  });

  it.each(['skip', 'block'] as const)('never reaches the model when the plugin answers %s', { timeout: 120_000 }, async action => {
    const { session } = await run({ screen: async () => ({ action, ghostId: 'plugin', ghostName: 'plugin', reason: 'stopped', failure: false }) });
    expect(session.screen).toHaveBeenCalled();
    expect(bodies).toEqual([]);
  });

  it('runs an ordinary remote task without any control exchange', { timeout: 120_000 }, async () => {
    const { controls, connection } = await run({ plugin: false });
    expect(controls).toEqual([]);
    expect(modelRequestItems(connection)).toEqual([]);
    expect(bodies).toHaveLength(1);
  });
});
