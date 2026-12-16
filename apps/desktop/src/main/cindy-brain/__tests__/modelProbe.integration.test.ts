import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { createGhostPageBridge } from '../../../shared/ghostPageBridge.js';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity.js';
import type { PluginTaskRoute } from '../../../shared/pluginTasks.js';
import { handlePluginHostToolRequest } from '../hostToolSlot.js';
import { runDesktopModelProbe } from '../modelProbeSlot.js';
import { GhostPipeDispatcher } from '../pipeDispatcher.js';
import { handlePluginTaskRequest } from '../taskSlot.js';

const tool = 'test_model_connection';
const directory = process.env.CINDY_MODEL_PROBE_DIR;
const direct = { providerId: 'custom', modelId: 'sample', agent: 'pi' };
const remote = { providerId: 'anthropic', modelId: 'sample', agent: 'claude-code', agentDeviceId: 'device-1' };

function setup(dir?: string, approved = true, stall = false) {
  const manifest = dir ? JSON.parse(readFileSync(join(dir, 'ghost.json'), 'utf8')) : {
    schemaVersion: 3, id: 'probe', tools: [{ name: tool }], agent: { tasks: true, hiddenTasks: true },
    mcpApps: { host: { contributions: [{ id: 'probe', title: 'Probe', position: 'model-picker.row-action', tool }] } },
  };
  const ghost = {
    dir: '/plugins/' + manifest.id, manifest, enabled: true, approval: { state: 'approved', revision: '1' },
    ...(approved ? { taskCapabilityApproved: true } : {}),
  } as InstalledGhost;
  const id = installedGhostStoragePart(ghost);
  const getGhost = () => ghost;
  const operations: string[] = [];
  let route: PluginTaskRoute | undefined;
  const connection = vi.fn(async (_input: unknown, signal?: AbortSignal) => {
    if (stall) await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }));
    return { ok: true, latencyMs: 10, modelId: 'sample' };
  });
  const fetch = vi.fn(async () => Response.json({ models: [{ id: 'sample', providerId: 'custom', agent: 'pi' }] }));
  const bridge = createGhostPageBridge({
    ping: async () => ({ ok: true, id }),
    send: async payload => {
      const { type } = payload as { type: string };
      if (type === 'tool-result') return dispatcher.handleToolResult(id, payload);
      if (type === 'host-request') return { uiLocale: 'en' };
      if (type === 'host-tool-request') return handlePluginHostToolRequest(id, payload, () => true, {
        getGhost, owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }), createRuntime: () => null,
        getModelProbeSignal: (pluginId, callId, query) => dispatcher.takeModelProbeSignal(pluginId, callId, query),
        modelProbe: (query, signal) => runDesktopModelProbe(query, {
          isCustomProvider: provider => provider === 'custom', testConnection: connection,
        }, signal),
      });
      if (type === 'tasks-request') return handlePluginTaskRequest(id, payload, {
        getGhost, isCurrent: () => true,
        handler: async (_, request) => {
          operations.push(request.kind);
          if (request.kind === 'create') {
            if (!request.hidden || !request.isolatedWorkspace || !request.callId ||
              !request.callId.startsWith('model-row:') || !request.route ||
              !dispatcher.modelRowTaskSignal(id, request.callId, request.route)) throw new Error('Expected an isolated task bound to the probe row');
            route = request.route;
            return { taskId: 'task', hidden: true, revision: 3, resolvedConfig: route };
          }
          if (request.kind === 'send' && request.expectedRevision !== 3) throw new Error('Stale revision');
          if (request.kind === 'getRun' && stall) return new Promise(() => {});
          return { taskId: 'task', runId: 'run', acceptedConfig: route, status: 'completed' };
        },
      });
      throw new Error('Unexpected bridge request');
    },
  });
  const dispatcher = new GhostPipeDispatcher({
    getGhost, runtimeStateOf: () => 'running', spawn: async () => ({ ok: true }),
    sendToGhost: (_, msg) => { bridge.deliver(msg); return true; },
    cancelRowAction: (_, callId) => bridge.deliver({ type: 'tool-cancel', callId }),
  });
  if (dir) runInNewContext(readFileSync(join(dir, 'main.js'), 'utf8'), {
    cindy: bridge.api, fetch, AbortController, AbortSignal, crypto: webcrypto, setTimeout, clearTimeout,
  });
  const controller = new AbortController();
  const invoke = (model: Record<string, unknown>, name = tool, rowAction = name === tool) =>
    dispatcher.callGhostTool({ ghostId: id, tool: name, args: { model }, ...(rowAction ? { modelRowAction: true, callId: 'model-row:' + webcrypto.randomUUID() } : {}), signal: controller.signal });
  return { invoke, controller, connection, operations, fetch, route: () => route, bridge };
}

it('does not bind a normal tool call to model diagnostics or change its cancellation behavior', async () => {
  const h = setup();
  let reply: unknown;
  h.bridge.api.onHostMessage(async msg => {
    if (!msg || typeof msg !== 'object' || !('type' in msg) || msg.type !== 'tool-call' || !('callId' in msg) || typeof msg.callId !== 'string') return;
    h.controller.abort();
    reply = await h.bridge.api.host.call('model-probe', 'probe', direct, { callId: msg.callId });
    await h.bridge.api.send({ type: 'tool-result', callId: msg.callId, ok: true, result: null });
  });
  await expect(h.invoke(direct, tool, false)).resolves.toMatchObject({ ok: true });
  expect(reply).toHaveProperty('isError', true);
  expect(h.connection).not.toHaveBeenCalled();
});

it('refuses a different model and a repeated diagnostic within the approved row call', async () => {
  const h = setup();
  const replies: unknown[] = [];
  h.bridge.api.onHostMessage(async msg => {
    if (!msg || typeof msg !== 'object' || !('type' in msg) || msg.type !== 'tool-call' || !('callId' in msg) || typeof msg.callId !== 'string') return;
    for (const query of [{ ...direct, modelId: 'other' }, direct, direct]) {
      replies.push(await h.bridge.api.host.call('model-probe', 'probe', query, { callId: msg.callId }));
    }
    await h.bridge.api.send({ type: 'tool-result', callId: msg.callId, ok: true, result: null });
  });
  await expect(h.invoke(direct)).resolves.toMatchObject({ ok: true });
  expect(replies[0]).toHaveProperty('isError', true);
  expect(replies[1]).not.toHaveProperty('isError', true);
  expect(replies[2]).toHaveProperty('isError', true);
  expect(h.connection).toHaveBeenCalledOnce();
});

it('cancels the bound row action even before it issues a nested host request', async () => {
  const h = setup();
  const receive = vi.fn();
  h.bridge.api.onHostMessage(receive);
  const pending = h.invoke(direct);
  h.controller.abort();
  await expect(pending).resolves.toMatchObject({ ok: false, errorCode: 'CANCELLED' });
  expect(receive).toHaveBeenLastCalledWith({ type: 'tool-cancel', callId: receive.mock.calls[0]![0].callId });
});

if (directory) describe('official model-probe through the desktop page bridge', () => {
  it('uses same-origin catalogue fetch and the exact saved model', async () => {
    const h = setup(directory);
    await expect(h.invoke({}, 'list_models')).resolves.toMatchObject({ result: { models: [{ modelId: 'sample' }] } });
    expect(h.fetch).toHaveBeenCalledWith('/agent-models');
    await expect(h.invoke(direct)).resolves.toMatchObject({ result: { status: 'ok', method: 'direct-probe' } });
    expect(h.connection).toHaveBeenCalledWith({ kind: 'saved', ...direct, requireGeneration: true }, expect.anything());
    expect(h.operations).toEqual([]);
  });

  it('does not route around missing consent', async () => {
    const h = setup(directory, false);
    await expect(h.invoke(direct)).resolves.toMatchObject({ result: { status: 'error' } });
    expect(h.connection).not.toHaveBeenCalled();
    expect(h.operations).toEqual([]);
  });

  it.each([
    [{ ...direct, providerId: 'openai', agent: 'codex', fast: 'ultrafast' }, 'codex', 'ultrafast'],
    [remote, 'cc', false],
    [{ ...remote, agentDeviceId: 'share:sample', agent: 'pi' }, 'pi', false],
    [{ ...direct, agent: 'acp', providerId: 'acp-plugin:example:probe' }, 'acp', false],
  ] as const)('validates and archives the exact route %j', async (model, agentKind, fastMode) => {
    const h = setup(directory);
    await expect(h.invoke(model)).resolves.toMatchObject({ result: { status: 'ok', method: 'hidden-task' } });
    expect(h.route()).toEqual({
      providerId: model.providerId, model: model.modelId, agentKind, effort: '', fastMode,
      ...('agentDeviceId' in model ? { agentDeviceId: model.agentDeviceId } : {}),
    });
    expect(h.operations).toEqual(['create', 'send', 'getRun', 'archive']);
  });

  it.each([direct, remote])('aborts the underlying operation for %j', async model => {
    const h = setup(directory, true, true);
    const pending = h.invoke(model);
    await vi.waitFor(() => expect(h.connection.mock.calls.length || h.operations.includes('getRun')).toBeTruthy());
    h.controller.abort();
    await expect(pending).resolves.toMatchObject({ ok: false, errorCode: 'CANCELLED' });
    if (model === direct) expect(h.connection.mock.calls[0]![1]?.aborted).toBe(true);
    else await vi.waitFor(() => expect(h.operations).toEqual(['create', 'send', 'getRun', 'cancel', 'archive']));
  });
});
