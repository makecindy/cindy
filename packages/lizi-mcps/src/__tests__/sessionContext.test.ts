import { createHash } from 'node:crypto';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { createOrcaMcpServer } from '../orca/server.js';
import { createLiziMcpProviders } from '../providers.js';
import { createXdtHelperMcpServer } from '../lizi_xdtHelperMcpServer.js';
import {
  getLiziMcpSessionContext,
  resolveLiziMcpSessionContext,
  runWithLiziMcpSessionContext,
} from '../session-context.js';
import type { OrcaMcpDeps } from '../orca/server.js';
import type { LiziMcpSessionContext } from '../types.js';
import { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { registerMergeQueuedMessagesTool } from '../xdt-helper/merge_queued_messages.js';
import type { RenameSessionsDeps } from '../xdt-helper/rename_sessions.js';
import type { SetCurrentSessionTitleDeps } from '../xdt-helper/set_current_session_title.js';

function parse(result: { content: Array<{ type: string; text?: string }> }) {
  const block = result.content[0];
  if (block?.type !== 'text' || typeof block.text !== 'string') {
    throw new Error('Expected first MCP content block to be text');
  }
  return JSON.parse(block.text);
}

const memoryScopesFor = (scopeKey: string) => scopeKey.startsWith('bot:')
  ? { user: null, project: scopeKey }
  : { user: 'user:account', project: scopeKey };

function openedMemoryScopes(getStore: { mock: { calls: unknown[][] }; mockClear(): unknown }): string[] {
  const keys = [...new Set(getStore.mock.calls.map(([key]) => String(key)))].sort();
  getStore.mockClear();
  return keys;
}

function tools(server: unknown) {
  return (
    server as {
      _registeredTools: Record<
        string,
        {
          description?: string;
          handler: (args: unknown) => Promise<unknown>;
          inputSchema?: { shape?: Record<string, unknown> };
        }
      >;
    }
  )._registeredTools;
}

function setupMergeRegistry() {
  const mergeWorkerQueuedMessages = vi.fn(async () => ({
    ok: true as const,
    workerId: 'worker-1',
    queuedMessageId: 'merged-1',
    messages: [
      {
        queuedMessageId: 'merged-1',
        position: 0,
        source: 'user' as const,
        content: 'merged',
        consuming: false,
        held: false,
      },
    ],
  }));
  const registry = new XdtHelperToolRegistry();
  registerMergeQueuedMessagesTool(registry, {
    getSessionContext: () => ({ sessionId: 'lead-1' }),
    mergeWorkerQueuedMessages,
  });
  return { registry, mergeWorkerQueuedMessages };
}

function createOrcaDeps(overrides: Partial<OrcaMcpDeps> = {}): OrcaMcpDeps {
  return {
    startTeam: vi.fn(async () => ({
      ok: true as const,
      teamId: 'team-1',
      workerPermissionMode: 'auto' as const,
    })),
    createWorker: vi.fn(async () => ({
      ok: true as const,
      workerId: 'worker-1',
      workerSessionId: 'worker-session-1',
    })),
    listWorkers: vi.fn(async () => ({ ok: true as const, workers: [] })),
    switchFocus: vi.fn(async () => ({
      ok: true as const,
      workerId: 'worker-1',
    })),
    sendToWorker: vi.fn(async () => ({
      ok: true as const,
      workerId: 'worker-1', workerSessionId: 'worker-session-1',
      agentKind: 'codex' as const,
      wakeKind: 'already-active' as const,
      targetTitle: null,
      targetLastUserSendAt: null,
    })),
    interruptWorker: vi.fn(async () => ({
      ok: true as const,
      workerId: 'worker-1', workerSessionId: 'worker-session-1',
      agentKind: 'codex' as const,
      queuedMessageId: 'queued-interrupt-1',
      stopOutcome: 'requested' as const,
      queuePaused: false,
    })),
    listWorkerQueuedMessages: vi.fn(async () => ({
      ok: true as const,
      workerId: 'worker-1',
      workerSessionId: 'worker-session-1',
      status: 'running',
      isWorking: true,
      willQueue: true,
      queuePaused: false,
      messages: [],
    })),
    updateWorkerQueuedMessage: vi.fn(async () => ({
      ok: true as const,
      workerId: 'worker-1',
      queuedMessageId: 'queued-1',
    })),
    cancelWorkerQueuedMessage: vi.fn(async () => ({
      ok: true as const,
      workerId: 'worker-1',
      queuedMessageId: 'queued-1',
    })),
    mergeWorkerQueuedMessages: vi.fn(async () => ({
      ok: true as const,
      workerId: 'worker-1',
      queuedMessageId: 'queued-1',
      messages: [],
    })),
    steerWorkerQueuedMessage: vi.fn(async () => ({
      ok: true as const,
      workerId: 'worker-1',
      queuedMessageId: 'queued-1',
      delivery: 'steered' as const,
    })),
    moveWorkerQueuedMessage: vi.fn(async () => ({
      ok: true as const,
      workerId: 'worker-1',
      queuedMessageId: 'queued-1',
      position: 0,
    })),
    holdWorkerQueuedMessage: vi.fn(async () => ({
      ok: true as const,
      workerId: 'worker-1',
      queuedMessageId: 'queued-1',
    })),
    releaseOwnQueueHold: vi.fn(async (_params: { callerLeadSessionId: string }) => ({
      ok: true as const,
      released: true as const,
    })),
    idleWorker: vi.fn(async () => ({ ok: true as const, workerId: 'worker-1' })),
    endTeam: vi.fn(async () => ({ ok: true as const })),
    archiveWorker: vi.fn(async () => ({ ok: true as const, workerId: 'worker-1' })),
    updateWorker: vi.fn(async () => ({
      ok: true as const,
      workerId: 'worker-1',
      role: 'reviewer',
      label: 'reviewer-2',
    })),
    setWorkerRuntime: vi.fn(async () => {
      const profile = { agentKind: 'claude-code' as const, model: 'claude-opus-5-5', providerId: 'gateway', effort: 'high' as const, fastMode: false };
      return {
        ok: true as const, workerId: 'worker-1', sessionId: 'worker-session-1', status: 'deferred' as const,
        effectiveBoundary: 'next_send' as const, generation: 4,
        effectiveProfile: { ...profile, providerId: 'subscription-account' },
        pendingMutation: { generation: 4, source: 'agent', profile },
      };
    }),
    listAvailableModels: vi.fn(async () => ({ ok: true as const })),
    getWorkspaceInfo: vi.fn(async () => ({
      ok: true as const,
      workflow: {
        workflow_id: 'team-1',
        lead_session_id: 'lead-1',
        status: 'active',
      },
      ui_capacity: 1,
      worker_count: 0,
      workers: [],
    })),
    getWorkerStatus: vi.fn(async () => ({
      ok: true as const,
      worker_id: 'worker-1',
      session_id: 'worker-session-1',
      status: 'done',
      session_status: 'not_running',
      idle_ms: 123,
      restored_from_storage: true,
    })),
    readWorker: vi.fn(async () => ({
      ok: true as const,
      worker_id: 'worker-1',
      session_id: 'worker-session-1',
      status: 'done',
      session_status: 'not_running',
      idle_ms: 0,
      restored_from_storage: true,
      result: 'worker output',
      turnError: null,
    })),
    ...overrides,
  };
}

describe('dynamic lizi MCP session context', () => {
  it('shows the remote default and lets the Lead defer single and batch assignments to it', async () => {
    const deps = createOrcaDeps({
      getWorkspaceInfo: async () => ({
        ok: true, workflow: null, ui_capacity: 2, worker_count: 0, workers: [],
        remote_worker_default: { agent: 'codex', model: 'remote', effort: 'low' },
      }),
    });
    const api = tools(createOrcaMcpServer(deps, {
      agentKind: 'codex', workingDir: '/repo', sessionId: 'lead-1', vendorOptions: { orcaRole: 'lead' },
    }));
    const workspace = parse(await api.get_workspace_info.handler({}) as never);
    expect(workspace.remote_worker_default).toEqual({ agent: 'codex', model: 'remote', effort: 'low' });
    const worker = { role: 'developer', label: 'build', execution_device_id: 'other' };
    await api.create_worker.handler(worker);
    await api.create_workers.handler({ workers: [
      { ...worker, label: 'test' }, { ...worker, label: 'review', agent: 'pi', model: 'other', effort: 'high' },
    ] });
    expect(vi.mocked(deps.createWorker).mock.calls.map(([request]) => request)).toMatchObject([
      { executionDeviceId: 'other', label: 'build', agent: undefined, model: undefined, effort: undefined },
      { executionDeviceId: 'other', label: 'test', agent: undefined, model: undefined, effort: undefined },
      { executionDeviceId: 'other', label: 'review', agent: 'pi', model: 'other', effort: 'high' },
    ]);
  });

  it('keeps the 22-tool Orca manifest order stable across server construction', () => {
    const context = {
      agentKind: 'codex' as const,
      workingDir: 'C:\\repo',
      sessionId: 'lead-1',
      vendorOptions: { orcaRole: 'lead' },
    };
    const first = Object.keys(tools(createOrcaMcpServer(createOrcaDeps(), context)));
    const second = Object.keys(tools(createOrcaMcpServer(createOrcaDeps(), context)));

    expect(first).toHaveLength(24);
    expect(first).toEqual(second);
    expect(first).toContain('create_worker');
    expect(first).toContain('create_workers');
    expect(first).toContain('interrupt_worker');
    expect(first).toContain('get_worker_queue_status');
    expect(first).toContain('merge_queued_messages');
    expect(first).toContain('steer_queued_message');
    expect(first).toContain('move_queued_message');
    expect(first).toContain('update_worker');
    expect(first).toContain('set_worker_runtime');
    expect(first).not.toContain('list_worker_queue');
  });

  it('keeps send_to_worker public schema free of interrupt controls', () => {
    const server = createOrcaMcpServer(createOrcaDeps(), {
      agentKind: 'codex',
      workingDir: '/repo',
      sessionId: 'lead-1',
      vendorOptions: { orcaRole: 'lead' },
    });
    const schemaKeys = Object.keys(
      tools(server).send_to_worker.inputSchema?.shape ?? {},
    );
    expect(schemaKeys).toEqual(['target_session_id', 'message', 'delivery', 'images']);
    expect(schemaKeys).not.toContain('interrupt');
  });

  it('routes update_worker through the caller lead context and rejects an empty patch', async () => {
    const deps = createOrcaDeps();
    const server = createOrcaMcpServer(deps, {
      agentKind: 'codex',
      workingDir: '/repo',
      sessionId: 'lead-1',
      vendorOptions: { orcaRole: 'lead' },
    });

    const result = await tools(server).update_worker.handler({
      worker_id: 'worker-1',
      role: 'reviewer',
      label: 'reviewer-2',
    });
    expect(parse(result as never)).toMatchObject({
      ok: true,
      worker_id: 'worker-1',
      role: 'reviewer',
      label: 'reviewer-2',
    });
    expect(deps.updateWorker).toHaveBeenCalledWith({
      callerLeadSessionId: 'lead-1',
      workerId: 'worker-1',
      role: 'reviewer',
      label: 'reviewer-2',
    });

    const empty = await tools(server).update_worker.handler({ worker_id: 'worker-1' });
    expect(parse(empty as never)).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    expect(deps.updateWorker).toHaveBeenCalledTimes(1);
  });

  it('routes set_worker_runtime through the caller lead and reports when the route lands', async () => {
    const deps = createOrcaDeps();
    const server = createOrcaMcpServer(deps, {
      agentKind: 'claude-code', workingDir: '/repo', sessionId: 'lead-1', vendorOptions: { orcaRole: 'lead' },
    });

    const result = parse(await tools(server).set_worker_runtime.handler({
      worker_id: 'worker-1', agent: 'claude-code', model: 'claude-opus-5-5', provider_id: 'gateway',
    }) as never);
    expect(result).toMatchObject({
      ok: true, worker_id: 'worker-1', session_id: 'worker-session-1', effective_boundary: 'next_send',
      pending: { profile: { agent: 'claude-code', model: 'claude-opus-5-5', provider_id: 'gateway' } },
    });
    expect(String(result.instruction)).toContain('send_to_worker');
    expect(deps.setWorkerRuntime).toHaveBeenCalledWith({
      callerLeadSessionId: 'lead-1', workerId: 'worker-1',
      patch: { harness: 'claude-code', model: 'claude-opus-5-5', providerId: 'gateway' },
    });

    for (const args of [
      { worker_id: 'worker-1', agent: 'codex' },
      { worker_id: 'worker-1' },
      { worker_id: 'worker-1', provider_device_id: 'mac-a', agent_device_id: 'mac-b' },
    ]) {
      expect(parse(await tools(server).set_worker_runtime.handler(args) as never))
        .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    }
    expect(deps.setWorkerRuntime).toHaveBeenCalledTimes(1);

    const moved = parse(await tools(server).set_worker_runtime.handler({
      worker_id: 'worker-1', provider_device_id: 'mac-studio',
    }) as never);
    expect(moved).toMatchObject({
      ok: true,
      effective: { provider_device_id: 'local' },
    });
    expect(deps.setWorkerRuntime).toHaveBeenLastCalledWith({
      callerLeadSessionId: 'lead-1', workerId: 'worker-1',
      patch: { agentDeviceId: 'mac-studio' },
    });

    await tools(server).set_worker_runtime.handler({
      worker_id: 'worker-1', agent_device_id: 'local',
    });
    expect(deps.setWorkerRuntime).toHaveBeenLastCalledWith({
      callerLeadSessionId: 'lead-1', workerId: 'worker-1',
      patch: { agentDeviceId: null },
    });

    (deps.setWorkerRuntime as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      workerId: 'worker-1',
      sessionId: 'worker-session-1',
      modelGroup: 'frontline',
      status: 'deferred',
      effectiveBoundary: 'next_send',
      generation: 2,
      effectiveProfile: { agentKind: 'codex', model: 'gpt-6', providerId: 'openai', effort: 'high', fastMode: false },
      pendingMutation: null,
    });
    const grouped = parse(await tools(server).set_worker_runtime.handler({
      worker_id: 'worker-1', model_group: 'frontline', effort: 'high',
    }) as never);
    expect(grouped).toMatchObject({ ok: true, model_group: 'frontline' });
    expect(deps.setWorkerRuntime).toHaveBeenLastCalledWith({
      callerLeadSessionId: 'lead-1',
      workerId: 'worker-1',
      patch: { modelGroup: 'frontline', effort: 'high' },
    });

    for (const conflict of [
      { worker_id: 'worker-1', model_group: 'frontline', model: 'gpt-6' },
      { worker_id: 'worker-1', model_group: 'frontline', agent: 'codex', model: 'gpt-6' },
      { worker_id: 'worker-1', model_group: 'frontline', provider_device_id: 'mac-studio' },
    ]) {
      expect(parse(await tools(server).set_worker_runtime.handler(conflict) as never))
        .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    }
  });

  it('forwards explicit send_to_worker delivery and reports steered or fallback receipts', async () => {
    const sendToWorker = vi.fn<OrcaMcpDeps['sendToWorker']>()
      .mockResolvedValueOnce({
        ok: true,
        workerId: 'worker-1', workerSessionId: 'worker-session-1',
        agentKind: 'codex',
        wakeKind: 'steered',
        targetTitle: null,
        targetLastUserSendAt: null,
      })
      .mockResolvedValueOnce({
        ok: true,
        workerId: 'worker-1', workerSessionId: 'worker-session-1',
        agentKind: 'codex',
        wakeKind: 'queued',
        targetTitle: null,
        targetLastUserSendAt: null,
        queuedMessageId: 'queued-2',
        steerFallbackReason: 'INPUT_BOUNDARY_BUSY',
      });
    const deps = createOrcaDeps({ sendToWorker });
    const server = createOrcaMcpServer(deps, {
      agentKind: 'codex',
      workingDir: '/repo',
      sessionId: 'lead-1',
      vendorOptions: { orcaRole: 'lead' },
    });

    const steered = parse(await tools(server).send_to_worker.handler({
      target_session_id: 'worker-session-1',
      message: 'fix: use the v2 endpoint',
      delivery: 'steer',
    }) as never);
    expect(steered).toMatchObject({ ok: true, wake_kind: 'already-active', steered: true });
    expect(steered).not.toHaveProperty('steer_fallback_reason');
    expect(steered).not.toHaveProperty('queued_message_id');

    const fallback = parse(await tools(server).send_to_worker.handler({
      target_session_id: 'worker-session-1',
      message: 'fix: use the v2 endpoint',
      delivery: 'steer',
    }) as never);
    expect(fallback).toMatchObject({
      ok: true,
      wake_kind: 'queued',
      queued_message_id: 'queued-2',
      steer_fallback_reason: 'INPUT_BOUNDARY_BUSY',
    });
    expect(sendToWorker).toHaveBeenNthCalledWith(1, {
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: 'fix: use the v2 endpoint',
      delivery: 'steer',
    });
    expect(tools(server).send_to_worker.description).toContain('delivery=steer');
    expect(tools(server).send_to_worker.description).toContain('steer_fallback_reason');
  });

  it('lists the Lead\'s own unread messages in a queued send_to_worker receipt', async () => {
    const deps = createOrcaDeps({
      sendToWorker: vi.fn<OrcaMcpDeps['sendToWorker']>(async () => ({
        ok: true, workerId: 'worker-1', workerSessionId: 'worker-session-1', agentKind: 'codex', wakeKind: 'queued', targetTitle: null,
        targetLastUserSendAt: null, queuedMessageId: 'queued-2',
      })),
      listWorkerQueuedMessages: vi.fn<OrcaMcpDeps['listWorkerQueuedMessages']>(async () => ({
        ok: true, workerId: 'worker-1', workerSessionId: 'worker-session-1', status: 'running',
        isWorking: true, willQueue: true, queuePaused: false,
        messages: [
          { queuedMessageId: 'queued-1', position: 0, source: 'lead', content: 'Use the v1 endpoint\nand retry', consuming: false, held: false },
          { queuedMessageId: 'typed-1', position: 1, source: 'user', content: 'typed by the user', consuming: false, held: false },
          { queuedMessageId: 'queued-2', position: 2, source: 'lead', content: 'Use the v2 endpoint', consuming: false, held: false },
        ],
      })),
    });
    const server = createOrcaMcpServer(deps, {
      agentKind: 'codex', workingDir: '/repo', sessionId: 'lead-1', vendorOptions: { orcaRole: 'lead' },
    });

    expect(parse(await tools(server).send_to_worker.handler({
      target_session_id: 'worker-session-1', message: 'Use the v2 endpoint',
    }) as never)).toMatchObject({
      ok: true,
      wake_kind: 'queued',
      queued_message_id: 'queued-2',
      queue_position: 2,
      queued_count: 3,
      other_queued_messages: [
        { queued_message_id: 'queued-1', position: 0, starts: 'Use the v1 endpoint and retry', consuming: false },
      ],
    });
    expect(deps.listWorkerQueuedMessages).toHaveBeenCalledExactlyOnceWith({
      callerLeadSessionId: 'lead-1', workerRef: 'worker-session-1',
    });
  });

  it('omits delivery from sendToWorker when the caller does not choose one', async () => {
    const deps = createOrcaDeps();
    const server = createOrcaMcpServer(deps, {
      agentKind: 'codex',
      workingDir: '/repo',
      sessionId: 'lead-1',
      vendorOptions: { orcaRole: 'lead' },
    });

    const result = parse(await tools(server).send_to_worker.handler({
      target_session_id: 'worker-session-1',
      message: 'next task',
    }) as never);
    expect(result).toMatchObject({ ok: true, wake_kind: 'already-active' });
    expect(result).not.toHaveProperty('steer_fallback_reason');
    expect(vi.mocked(deps.sendToWorker).mock.calls[0]?.[0]).not.toHaveProperty('delivery');
  });

  it('forwards send_to_worker images to the host and omits them when absent', async () => {
    const deps = createOrcaDeps();
    const server = createOrcaMcpServer(deps, {
      agentKind: 'codex',
      workingDir: '/repo',
      sessionId: 'lead-1',
      vendorOptions: { orcaRole: 'lead' },
    });

    await tools(server).send_to_worker.handler({
      target_session_id: 'worker-session-1',
      message: 'review this',
      images: ['/tmp/a.png', '/tmp/b.jpg'],
    } as never);
    expect(vi.mocked(deps.sendToWorker).mock.calls[0]?.[0]).toMatchObject({
      images: ['/tmp/a.png', '/tmp/b.jpg'],
    });

    await tools(server).send_to_worker.handler({
      target_session_id: 'worker-session-1',
      message: 'text only',
    } as never);
    expect(vi.mocked(deps.sendToWorker).mock.calls[1]?.[0]).not.toHaveProperty('images');
  });

  it('reads the caller own input queue when get_worker_queue_status omits worker_id', async () => {
    const deps = createOrcaDeps({
      listWorkerQueuedMessages: vi.fn(async () => ({
        ok: true as const,
        workerId: null,
        workerSessionId: 'lead-1',
        status: 'running',
        isWorking: true,
        willQueue: true,
        queuePaused: false,
        messages: [
          {
            queuedMessageId: 'report-1',
            position: 0,
            source: 'worker' as const,
            content: 'worker report',
            consuming: false,
            held: false,
          },
        ],
      })),
    });
    const server = createOrcaMcpServer(deps, {
      agentKind: 'codex',
      workingDir: '/repo',
      sessionId: 'lead-1',
      vendorOptions: { orcaRole: 'lead' },
    });

    const result = parse(await tools(server).get_worker_queue_status.handler({}) as never);
    expect(result).toMatchObject({
      ok: true,
      worker_id: null,
      worker_session_id: 'lead-1',
      queued_count: 1,
      queue: [{ queued_message_id: 'report-1', source: 'worker' }],
    });
    expect(vi.mocked(deps.listWorkerQueuedMessages).mock.calls[0]?.[0]).toEqual({
      callerLeadSessionId: 'lead-1',
    });
  });

  it('steers a queued message and reports a retained fallback with its reason', async () => {
    const steerWorkerQueuedMessage = vi.fn<OrcaMcpDeps['steerWorkerQueuedMessage']>()
      .mockResolvedValueOnce({
        ok: true,
        workerId: 'worker-1',
        queuedMessageId: 'queued-1',
        delivery: 'steered',
      })
      .mockResolvedValueOnce({
        ok: true,
        workerId: null,
        queuedMessageId: 'report-1',
        delivery: 'queued',
        reason: 'NO_ACTIVE_TURN',
      })
      .mockResolvedValueOnce({
        ok: false,
        errorCode: 'NOT_ORCA_MESSAGE',
        message: 'not a worker report',
      });
    const deps = createOrcaDeps({ steerWorkerQueuedMessage });
    const server = createOrcaMcpServer(deps, {
      agentKind: 'codex',
      workingDir: '/repo',
      sessionId: 'lead-1',
      vendorOptions: { orcaRole: 'lead' },
    });

    const steered = parse(await tools(server).steer_queued_message.handler({
      worker_id: 'worker-1',
      queued_message_id: 'queued-1',
    }) as never);
    expect(steered).toEqual({
      ok: true,
      worker_id: 'worker-1',
      queued_message_id: 'queued-1',
      delivery: 'steered',
    });
    expect(steerWorkerQueuedMessage).toHaveBeenNthCalledWith(1, {
      callerLeadSessionId: 'lead-1',
      workerRef: 'worker-1',
      queuedMessageId: 'queued-1',
    });

    const retained = parse(await tools(server).steer_queued_message.handler({
      queued_message_id: 'report-1',
    }) as never);
    expect(retained).toEqual({
      ok: true,
      worker_id: null,
      queued_message_id: 'report-1',
      delivery: 'queued',
      reason: 'NO_ACTIVE_TURN',
    });
    expect(steerWorkerQueuedMessage).toHaveBeenNthCalledWith(2, {
      callerLeadSessionId: 'lead-1',
      queuedMessageId: 'report-1',
    });

    expect(parse(await tools(server).steer_queued_message.handler({
      queued_message_id: 'user-1',
    }) as never)).toMatchObject({ ok: false, errorCode: 'NOT_ORCA_MESSAGE' });
    expect(Object.keys(tools(server).steer_queued_message.inputSchema?.shape ?? {})).toEqual([
      'worker_id',
      'queued_message_id',
    ]);
  });

  it('moves a queued message and returns the final position', async () => {
    const moveWorkerQueuedMessage = vi.fn<OrcaMcpDeps['moveWorkerQueuedMessage']>(async () => ({
      ok: true as const,
      workerId: null,
      queuedMessageId: 'report-1',
      position: 2,
    }));
    const deps = createOrcaDeps({ moveWorkerQueuedMessage });
    const server = createOrcaMcpServer(deps, {
      agentKind: 'codex',
      workingDir: '/repo',
      sessionId: 'lead-1',
      vendorOptions: { orcaRole: 'lead' },
    });

    expect(parse(await tools(server).move_queued_message.handler({
      queued_message_id: 'report-1',
      position: 99,
    }) as never)).toEqual({
      ok: true,
      worker_id: null,
      queued_message_id: 'report-1',
      position: 2,
    });
    expect(moveWorkerQueuedMessage).toHaveBeenCalledWith({
      callerLeadSessionId: 'lead-1',
      queuedMessageId: 'report-1',
      position: 99,
    });

    await tools(server).move_queued_message.handler({
      worker_id: 'worker-1',
      queued_message_id: 'queued-1',
      position: 0,
    });
    expect(moveWorkerQueuedMessage).toHaveBeenLastCalledWith({
      callerLeadSessionId: 'lead-1',
      workerRef: 'worker-1',
      queuedMessageId: 'queued-1',
      position: 0,
    });
    expect(Object.keys(tools(server).move_queued_message.inputSchema?.shape ?? {})).toEqual([
      'worker_id',
      'queued_message_id',
      'position',
    ]);
  });

  it('exposes interrupt_worker as the sole interrupt contract', async () => {
    const deps = createOrcaDeps();
    const server = createOrcaMcpServer(deps, {
      agentKind: 'codex',
      workingDir: '/repo',
      sessionId: 'lead-1',
      vendorOptions: { orcaRole: 'lead' },
    });

    const result = await tools(server).interrupt_worker.handler({
      target_session_id: 'worker-session-1',
      message: 'replace active work',
    });
    expect(parse(result as never)).toMatchObject({
      ok: true,
      target_session_id: 'worker-session-1',
      queued_message_id: 'queued-interrupt-1',
      stop_outcome: 'requested',
      queue_paused: false,
    });
    expect(deps.interruptWorker).toHaveBeenCalledWith({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: 'replace active work',
    });
    expect(tools(server).interrupt_worker.description).toContain(
      'This ends the unfinished turn. Do not use it for additional context, progress requests, or independent follow-up work; use send_to_worker instead.',
    );
  });

  it('reports when idle_worker kept a cross-computer Worker runtime loaded', async () => {
    const idleWorker = vi.fn(async () => ({ ok: true as const, workerId: 'worker-1', remoteRuntimeRetained: true as const }));
    const deps = createOrcaDeps({ idleWorker });
    const server = createOrcaMcpServer(deps, {
      agentKind: 'codex',
      workingDir: '/repo',
      sessionId: 'lead-1',
      vendorOptions: { orcaRole: 'lead' },
    });

    const remote = parse(await tools(server).idle_worker.handler({ worker_id: 'worker-1' }) as never);
    expect(remote).toMatchObject({ ok: true, worker_id: 'worker-1', remote_runtime_released: false });
    expect(remote.instruction).toContain('archive_worker');
    expect(remote.instruction).not.toContain('内存已释放');

    idleWorker.mockResolvedValueOnce({ ok: true, workerId: 'worker-1' } as never);
    const local = parse(await tools(server).idle_worker.handler({ worker_id: 'worker-1' }) as never);
    expect(local).not.toHaveProperty('remote_runtime_released');
    expect(local.instruction).toBe('Worker is now idle. SDK 进程已关闭, 内存已释放。');
  });

  it('returns worker flow status and the complete visible queue', async () => {
    const deps = createOrcaDeps({
      listWorkerQueuedMessages: vi.fn(async () => ({
        ok: true as const,
        workerId: 'worker-1',
        workerSessionId: 'worker-session-1',
        status: 'running',
        isWorking: true,
        willQueue: true,
        queuePaused: true,
        messages: [
          {
            queuedMessageId: 'active-1',
            position: 0,
            source: 'lead' as const,
            content: 'being accepted',
            consuming: true,
            held: false,
          },
        ],
      })),
    });
    const server = createOrcaMcpServer(deps, {
      agentKind: 'codex',
      workingDir: '/repo',
      sessionId: 'lead-1',
      vendorOptions: { orcaRole: 'lead' },
    });

    const result = await tools(server).get_worker_queue_status.handler({
      worker_id: 'worker-1',
    });
    expect(parse(result as never)).toMatchObject({
      ok: true,
      status: 'running',
      is_working: true,
      will_queue: true,
      queued_count: 1,
      queue_paused: true,
      queue: [{ queued_message_id: 'active-1', consuming: true }],
    });
  });

  it('uses the same queued_count for a consuming item in workspace and queue status', async () => {
    const consuming = {
      queuedMessageId: 'consuming-1',
      position: 0,
      source: 'lead' as const,
      content: 'crossing dispatch boundary',
      consuming: true,
      held: false,
    };
    const deps = createOrcaDeps({
      getWorkspaceInfo: vi.fn(async () => ({
        ok: true as const,
        workflow: null,
        ui_capacity: 1,
        worker_count: 1,
        workers: [{
          worker_id: 'worker-1',
          session_id: 'worker-session-1',
          status: 'running',
          session_status: 'active',
          idle_ms: null,
          restored_from_storage: false,
          is_working: true,
          will_queue: true,
          queued_count: 1,
          queue_paused: false,
          label: 'dev',
          role: 'developer',
          agent_kind: 'codex' as const,
          model: 'gpt-5.5',
          effort: 'high',
          focused: true,
          working_dir: '/repo',
          owns_worktree: true,
          worktree: { path: '/repo', branch: 'worker/dev' },
        }],
      })),
      listWorkerQueuedMessages: vi.fn(async () => ({
        ok: true as const,
        workerId: 'worker-1',
        workerSessionId: 'worker-session-1',
        status: 'running',
        isWorking: true,
        willQueue: true,
        queuePaused: false,
        messages: [consuming],
      })),
    });
    const server = createOrcaMcpServer(deps, {
      agentKind: 'codex',
      workingDir: '/repo',
      sessionId: 'lead-1',
      vendorOptions: { orcaRole: 'lead' },
    });

    const workspace = parse(await tools(server).get_workspace_info.handler({}) as never);
    const queue = parse(
      await tools(server).get_worker_queue_status.handler({ worker_id: 'worker-1' }) as never,
    );
    expect(workspace).toMatchObject({ workers: [{ queued_count: 1, owns_worktree: true, worktree: { path: '/repo', branch: 'worker/dev' } }] });
    expect(queue).toMatchObject({ queued_count: 1, queue: [{ consuming: true }] });
  });

  it('returns the remote queue limitation to the Lead for inspection and cancellation', async () => {
    const unsupported = { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Open the original task on the execution device.' } as const;
    const server = createOrcaMcpServer(createOrcaDeps({
      listWorkerQueuedMessages: async () => unsupported,
      cancelWorkerQueuedMessage: async () => unsupported,
    }), { agentKind: 'codex', workingDir: '/repo', sessionId: 'lead-1', vendorOptions: { orcaRole: 'lead' } });
    const lead = tools(server);
    const target = { worker_id: 'worker-1' };
    for (const result of [
      await lead.get_worker_queue_status.handler(target),
      await lead.cancel_queued_message.handler({ ...target, queued_message_id: 'queued-1' }),
    ]) {
      expect(parse(result as never)).toEqual({
        ok: false, errorCode: unsupported.errorCode, data: { hint: unsupported.message },
      });
    }
  });

  it('returns QUEUE_CHANGED with the latest queue from atomic merge', async () => {
    const deps = createOrcaDeps({
      mergeWorkerQueuedMessages: vi.fn(async () => ({
        ok: false as const,
        errorCode: 'QUEUE_CHANGED' as const,
        message: 'queue changed',
        messages: [
          {
            queuedMessageId: 'latest-1',
            position: 0,
            source: 'user' as const,
            content: 'latest',
            consuming: false,
            held: false,
          },
        ],
      })),
    });
    const server = createOrcaMcpServer(deps, {
      agentKind: 'codex',
      workingDir: '/repo',
      sessionId: 'lead-1',
      vendorOptions: { orcaRole: 'lead' },
    });

    const result = await tools(server).merge_queued_messages.handler({
      worker_id: 'worker-1',
      queued_message_ids: ['q1', 'q2'],
      message: 'merged',
    });
    expect(parse(result as never)).toMatchObject({
      ok: false,
      errorCode: 'QUEUE_CHANGED',
      data: {
        queue: [{ queued_message_id: 'latest-1', source: 'user' }],
      },
    });
  });

  it('flattens a one-level-nested queued_message_ids array instead of failing schema validation', async () => {
    const { registry, mergeWorkerQueuedMessages } = setupMergeRegistry();
    const result = await registry.call('merge_queued_messages', {
      worker_id: 'worker-1',
      queued_message_ids: [['q1', 'q2']],
      message: 'merged',
    });
    expect(result.isError).toBeUndefined();
    expect(mergeWorkerQueuedMessages).toHaveBeenCalledWith(
      expect.objectContaining({ queuedMessageIds: ['q1', 'q2'] }),
    );
  });

  it('unwraps the XML-style {item:[...]} wrapper for queued_message_ids', async () => {
    const { registry, mergeWorkerQueuedMessages } = setupMergeRegistry();
    const result = await registry.call('merge_queued_messages', {
      worker_id: 'worker-1',
      queued_message_ids: { item: ['q1', 'q2'] },
      message: 'merged',
    });
    expect(result.isError).toBeUndefined();
    expect(mergeWorkerQueuedMessages).toHaveBeenCalledWith(
      expect.objectContaining({ queuedMessageIds: ['q1', 'q2'] }),
    );
  });

  it('still rejects folded single-id and non-array junk forms for queued_message_ids', async () => {
    const { registry, mergeWorkerQueuedMessages } = setupMergeRegistry();
    for (const queued_message_ids of [{ item: 'q1' }, 'q1', { foo: ['q1', 'q2'] }]) {
      const result = await registry.call('merge_queued_messages', {
        worker_id: 'worker-1',
        queued_message_ids,
        message: 'merged',
      });
      expect(result.isError).toBe(true);
    }
    expect(mergeWorkerQueuedMessages).not.toHaveBeenCalled();
  });

  it('coerces {item:[...]} through the real MCP SDK entry where DirectToolSink registers', async () => {
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const mergeWorkerQueuedMessages = vi.fn(async () => ({
      ok: true as const,
      workerId: 'worker-1',
      queuedMessageId: 'merged-1',
      messages: [],
    }));
    const server = createOrcaMcpServer(
      createOrcaDeps({ mergeWorkerQueuedMessages }),
      {
        agentKind: 'codex',
        workingDir: '/repo',
        sessionId: 'lead-1',
        vendorOptions: { orcaRole: 'lead' },
      },
    );
    const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'session-context-orca-entry', version: '0.0.0' });
    await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
    try {
      const result = await client.callTool({
        name: 'merge_queued_messages',
        arguments: {
          worker_id: 'worker-1',
          queued_message_ids: { item: ['q1', 'q2'] },
          message: 'merged',
        },
      });
      expect((result as { isError?: boolean }).isError).toBeFalsy();
      expect(mergeWorkerQueuedMessages).toHaveBeenCalledWith(
        expect.objectContaining({ queuedMessageIds: ['q1', 'q2'] }),
      );

      const bad = await client.callTool({
        name: 'merge_queued_messages',
        arguments: {
          worker_id: 'worker-1',
          queued_message_ids: { foo: ['q1', 'q2'] },
          message: 'merged',
        },
      });
      expect((bad as { isError?: boolean }).isError).toBe(true);
      expect(mergeWorkerQueuedMessages).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('keeps Bot Home Memory available when global Maker Memory is disabled', () => {
    const getManager = () => ({ isEnabled: () => false }) as never;
    const provider = createLiziMcpProviders({ memory: { getManager } })
      .find((item) => item.name === 'cindy_memory');
    if (!provider) throw new Error('cindy_memory provider missing');
    expect(provider.isEnabled?.({
      agentKind: 'pi',
      workingDir: '/bot/workspace',
      memoryScopeKey: 'bot:bot-a',
      vendorOptions: {},
    })).toBe(true);
    expect(provider.isEnabled?.({
      agentKind: 'pi',
      workingDir: '/ordinary/project',
      vendorOptions: {},
    })).toBe(false);
  });

  it('lets cindy_memory resolve the workingDir from the bound Claude session', async () => {
    const workingDir = path.resolve(path.sep, 'claude-repo');
    const getStore = vi.fn(async (_workdir: string) => ({
      list: vi.fn(async () => []),
    }));
    const getManager = () => ({
      isEnabled: () => true,
      getStore,
      findParentScopes: async () => [],
      memoryScopesFor,
    }) as never;
    const provider = createLiziMcpProviders({ memory: { getManager } })
      .find((p) => p.name === 'cindy_memory');
    if (!provider) throw new Error('cindy_memory provider missing');

    const cfg = provider.toClaudeSdkConfig({
      agentKind: 'claude-code',
      workingDir,
      vendorOptions: {},
    }) as { type: 'sdk'; instance: unknown };

    const result = await tools(cfg.instance).call_tool.handler({
      name: 'memory_list',
      args: {},
    });

    expect(parse(result as never)).toMatchObject({ ok: true, data: [] });
    expect(openedMemoryScopes(getStore)).toEqual([workingDir, 'user:account']);
  });

  it('lets cindy_memory resolve the current Codex workingDir dynamically', async () => {
    const workingDir = path.resolve(path.sep, 'repo');
    const getStore = vi.fn(async (workdir: string) => {
      if (!workdir) throw new Error('MakerMemoryManager.getStore: absWorkdir required');
      return {
        list: vi.fn(async () => workdir !== workingDir ? [] : [
          {
            filename: 'project_codex-memory.md',
            frontmatter: {
              type: 'project',
              title: 'Codex memory',
              description: 'resolved from dynamic context',
              updatedAt: '2026-06-24T00:00:00.000Z',
            },
            sizeBytes: 123,
          },
        ]),
      };
    });
    const getManager = () => ({
      isEnabled: () => true,
      getStore,
      findParentScopes: async () => [],
      memoryScopesFor,
    }) as never;
    const provider = createLiziMcpProviders({ memory: { getManager } })
      .find((p) => p.name === 'cindy_memory');
    if (!provider) throw new Error('cindy_memory provider missing');

    const cfg = provider.toClaudeSdkConfig({
      agentKind: 'codex',
      workingDir: '',
      vendorOptions: {},
    }) as { type: 'sdk'; instance: unknown };
    const server = cfg.instance;

    const withoutCtx = await tools(server).call_tool.handler({
      name: 'memory_list',
      args: {},
    });
    expect(parse(withoutCtx as never)).toMatchObject({
      ok: false,
      code: 'INTERNAL',
    });
    expect(openedMemoryScopes(getStore)).toEqual(['']);

    const withCtx = await runWithLiziMcpSessionContext(
      {
        agentKind: 'codex',
        workingDir,
        sessionId: 'codex-current-session',
        vendorOptions: {},
      },
      () =>
        tools(server).call_tool.handler({
          name: 'memory_list',
          args: {},
        }),
    );

    expect(parse(withCtx as never)).toMatchObject({
      ok: true,
      data: [
        {
          scope: 'project',
          filename: 'project_codex-memory.md',
          type: 'project',
          title: 'Codex memory',
          description: 'resolved from dynamic context',
          updatedAt: '2026-06-24T00:00:00.000Z',
          sizeBytes: 123,
        },
      ],
    });
    expect(openedMemoryScopes(getStore)).toEqual([workingDir, 'user:account']);
  });

  it('scopes cindy_memory stores by remoteHostId for SSH remote session contexts', async () => {
    const getStore = vi.fn(async (_workdir: string) => ({
      list: vi.fn(async () => []),
    }));
    const getManager = () => ({
      isEnabled: () => true,
      getStore,
      findParentScopes: async () => [],
      memoryScopesFor,
    }) as never;
    const provider = createLiziMcpProviders({ memory: { getManager } })
      .find((p) => p.name === 'cindy_memory');
    if (!provider) throw new Error('cindy_memory provider missing');

    const cfg = provider.toClaudeSdkConfig({
      agentKind: 'codex',
      workingDir: '',
      vendorOptions: {},
    }) as { type: 'sdk'; instance: unknown };
    const server = cfg.instance;

    const remote = await runWithLiziMcpSessionContext(
      {
        agentKind: 'claude-code',
        workingDir: '/home/me/proj',
        remoteHostId: 'my-ssh-host',
        sessionId: 'remote-session',
        vendorOptions: {},
      },
      () => tools(server).call_tool.handler({ name: 'memory_list', args: {} }),
    );
    expect(parse(remote as never)).toMatchObject({ ok: true, data: [] });
    expect(openedMemoryScopes(getStore)).toEqual(['ssh:my-ssh-host:/home/me/proj', 'user:account']);

    const localWorkingDir = path.resolve(path.sep, 'home', 'me', 'proj');
    const local = await runWithLiziMcpSessionContext(
      {
        agentKind: 'claude-code',
        workingDir: localWorkingDir,
        sessionId: 'local-session',
        vendorOptions: {},
      },
      () => tools(server).call_tool.handler({ name: 'memory_list', args: {} }),
    );
    expect(parse(local as never)).toMatchObject({ ok: true, data: [] });
    expect(openedMemoryScopes(getStore)).toEqual([localWorkingDir, 'user:account']);
  });

  it('uses the host-owned Bot memory scope instead of the route workdir', async () => {
    const getStore = vi.fn(async (_scope: string) => ({
      list: vi.fn(async () => []),
    }));
    const getManager = () => ({
      isEnabled: () => true,
      getStore,
      findParentScopes: async () => [],
      memoryScopesFor,
    }) as never;
    const provider = createLiziMcpProviders({ memory: { getManager } })
      .find((p) => p.name === 'cindy_memory');
    if (!provider) throw new Error('cindy_memory provider missing');

    const cfg = provider.toClaudeSdkConfig({
      agentKind: 'claude-code',
      workingDir: '/project-a',
      memoryScopeKey: 'bot:release-helper',
      vendorOptions: {},
    }) as { type: 'sdk'; instance: unknown };

    const result = await tools(cfg.instance).call_tool.handler({
      name: 'memory_list',
      args: {},
    });

    expect(parse(result as never)).toMatchObject({ ok: true, data: [] });
    expect(openedMemoryScopes(getStore)).toEqual(['bot:release-helper']);
  });

  it('passes host-owned Bot identity to session_search without exposing it as tool input', async () => {
    const hits = [{
      sessionId: 'history-session',
      sessionUrl: 'cindy://session/history-session?device=host-device',
      messageId: 'm1', role: 'user', snippet: 'release', ts: 1, score: -1,
    }];
    const searchSessions = vi.fn(async () => hits);
    const getManager = () => ({
      isEnabled: () => true,
      getStore: vi.fn(),
    }) as never;
    const provider = createLiziMcpProviders({ memory: { getManager, searchSessions } })
      .find((p) => p.name === 'cindy_memory');
    if (!provider) throw new Error('cindy_memory provider missing');

    const cfg = provider.toClaudeSdkConfig({
      agentKind: 'claude-code',
      workingDir: '/project-a',
      memoryScopeKey: 'bot:release-helper',
      sessionId: 'bot-session-a',
      vendorOptions: {},
    }) as { type: 'sdk'; instance: unknown };

    const result = await tools(cfg.instance).call_tool.handler({
      name: 'session_search',
      args: { query: 'release' },
    });

    expect(parse(result as never)).toMatchObject({ ok: true, data: { hits, count: 1 } });
    expect(searchSessions).toHaveBeenCalledWith('release', {
      callerMemoryScopeKey: 'bot:release-helper',
      callerSessionId: 'bot-session-a',
    });
  });

  it('advertises Cindy as the helper self-inspection category', async () => {
    const server = createXdtHelperMcpServer(
      {},
      { agentKind: 'codex', workingDir: '', vendorOptions: {} },
    );

    const listed = await tools(server).list_tools.handler({});
    expect(parse(listed as never).categories).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'cindy' })]),
    );
  });

  it('lets cindy_helper resolve the current Codex session id dynamically', async () => {
    const server = createXdtHelperMcpServer(
      {},
      {
        agentKind: 'codex',
        workingDir: '',
        vendorOptions: {},
      },
    );

    const withoutCtx = await tools(server).call_tool.handler({
      name: 'get_current_session_id',
      args: {},
    });
    expect(parse(withoutCtx as never)).toMatchObject({
      ok: false,
      errorCode: 'NO_SESSION_CONTEXT',
    });

    const withCtx = await runWithLiziMcpSessionContext(
      {
        agentKind: 'codex',
        workingDir: '/repo',
        sessionId: 'codex-current-session',
        vendorOptions: {},
      },
      () =>
        tools(server).call_tool.handler({
          name: 'get_current_session_id',
          args: {},
        }),
    );

    expect(parse(withCtx as never)).toMatchObject({
      ok: true,
      session_id: 'codex-current-session',
      agent_kind: 'codex',
      working_dir: '/repo',
    });
  });

  it('returns current project membership and keeps explicit no-project distinct from lookup failure', async () => {
    const getSessionProject = vi.fn().mockResolvedValue({
      projectDir: '/repo', workspaceKind: 'project', remoteHostId: null,
    });
    const server = createXdtHelperMcpServer({ getSessionProject }, {
      agentKind: 'codex', workingDir: '/temporary-worktree', sessionId: 'caller',
    });
    const read = async () => parse(await tools(server).call_tool.handler({
      name: 'get_current_session_id', args: {},
    }) as never);
    expect(await read()).toMatchObject({
      ok: true, session_id: 'caller', project_path: '/repo',
      working_dir: '/temporary-worktree', workspace_kind: 'project', remote_host_id: null,
    });
    expect(getSessionProject).toHaveBeenCalledWith('caller');
    getSessionProject.mockResolvedValue({ projectDir: null, workspaceKind: 'dialogue', remoteHostId: null });
    expect(await read()).toMatchObject({ project_path: null, workspace_kind: 'dialogue' });
    getSessionProject.mockRejectedValue(new Error('storage unavailable'));
    const unavailable = await read();
    expect(unavailable).toMatchObject({ ok: true, session_id: 'caller', project_lookup_error: expect.any(String) });
    expect(unavailable).not.toHaveProperty('project_path');
  });

  it('returns the execution-device Worker origin from the authoritative context', async () => {
    const lead = { leadDeviceId: 'pc', leadSessionId: 'lead-1', workerLabel: 'tester' };
    const server = createXdtHelperMcpServer({}, {
      agentKind: 'codex', workingDir: '/worker', sessionId: 'remote-worker',
      vendorOptions: { orcaRemoteWorker: true, orcaRemoteLead: lead },
    });
    const result = await tools(server).call_tool.handler({ name: 'get_current_session_id', args: {} });
    expect(parse(result as never)).toMatchObject({ ok: true, session_id: 'remote-worker', orca_remote_lead: lead });
  });

  it('fails closed when the authoritative accessor cannot resolve a session', async () => {
    const provider = createLiziMcpProviders({ xdtHelper: {} }).find(
      (candidate) => candidate.name === 'cindy_helper',
    );
    if (!provider) throw new Error('cindy_helper provider missing');

    const cfg = provider.toClaudeSdkConfig({
      agentKind: 'codex',
      workingDir: '/captured-other-workdir',
      sessionId: 'captured-other-session',
      vendorOptions: { source: 'captured-other-source' },
      getSessionContext: () => undefined,
    }) as { type: 'sdk'; instance: unknown };

    const result = await tools(cfg.instance).call_tool.handler({
      name: 'get_current_session_id',
      args: {},
    });

    expect(parse(result as never)).toMatchObject({
      ok: false,
      errorCode: 'NO_SESSION_CONTEXT',
    });
  });

  it('keeps a sessionInstanceId-only captured context isolated from ambient ALS', () => {
    const capturedContext: LiziMcpSessionContext = {
      agentKind: 'claude-code',
      workingDir: '',
      sessionInstanceId: 'cc-instance',
    };

    const resolved = runWithLiziMcpSessionContext(
      {
        agentKind: 'codex',
        workingDir: '/codex-repo',
        sessionId: 'codex-session',
        sessionInstanceId: 'codex-instance',
      },
      () => resolveLiziMcpSessionContext(capturedContext),
    );

    expect(resolved).toBe(capturedContext);
    expect(resolved).toMatchObject({
      agentKind: 'claude-code',
      sessionInstanceId: 'cc-instance',
    });
    expect(resolved.sessionId).toBeUndefined();
  });

  it('keeps concurrent Claude Code and Codex helper calls on their own session ids', async () => {
    const provider = createLiziMcpProviders({ xdtHelper: {} }).find(
      (candidate) => candidate.name === 'cindy_helper',
    );
    if (!provider) throw new Error('cindy_helper provider missing');

    const claudeContext: LiziMcpSessionContext = {
      agentKind: 'claude-code' as const,
      workingDir: '/cc-repo',
      sessionId: 'cc-session',
      vendorOptions: {},
      getSessionContext: () => claudeContext,
    };
    const codexFactoryContext = {
      agentKind: 'codex' as const,
      workingDir: '',
      vendorOptions: {},
      getSessionContext: getLiziMcpSessionContext,
    };
    const claudeServer = (
      provider.toClaudeSdkConfig(claudeContext) as {
        type: 'sdk';
        instance: unknown;
      }
    ).instance;
    const codexServer = (
      provider.toClaudeSdkConfig(codexFactoryContext) as {
        type: 'sdk';
        instance: unknown;
      }
    ).instance;

    const codexRequestContext = {
      agentKind: 'codex' as const,
      workingDir: '/codex-repo',
      sessionId: 'codex-session',
      vendorOptions: {},
    };
    const [claudeResult, codexResult] = await runWithLiziMcpSessionContext(
      codexRequestContext,
      async () =>
        Promise.all([
          tools(claudeServer).call_tool.handler({
            name: 'get_current_session_id',
            args: {},
          }),
          tools(codexServer).call_tool.handler({
            name: 'get_current_session_id',
            args: {},
          }),
        ]),
    );

    expect(parse(claudeResult as never)).toMatchObject({
      ok: true,
      session_id: 'cc-session',
      agent_kind: 'claude-code',
      working_dir: '/cc-repo',
    });
    expect(parse(codexResult as never)).toMatchObject({
      ok: true,
      session_id: 'codex-session',
      agent_kind: 'codex',
      working_dir: '/codex-repo',
    });
  });

  it('keeps scheduler caller ownership fail-closed when dynamic context is absent', async () => {
    const resolveInflightRunForSession = vi.fn(() => 'wrong-run');
    const silenceRun = vi.fn(() => true);
    const provider = createLiziMcpProviders({
      scheduler: {
        getScheduler: () =>
          ({ resolveInflightRunForSession, silenceRun }) as never,
      },
    }).find((candidate) => candidate.name === 'cindy_scheduler');
    if (!provider) throw new Error('cindy_scheduler provider missing');

    const cfg = provider.toClaudeSdkConfig({
      agentKind: 'codex',
      workingDir: '/captured-other-workdir',
      sessionId: 'captured-other-session',
      vendorOptions: {},
      getSessionContext: () => undefined,
    }) as { type: 'sdk'; instance: unknown };
    const result = await tools(cfg.instance).call_tool.handler({
      name: 'schedule_silence_current_run',
      args: { runId: 'explicit-run' },
    });

    expect(parse(result as never)).toMatchObject({
      ok: true,
      data: { silenced: true, runId: 'explicit-run' },
    });
    expect(resolveInflightRunForSession).not.toHaveBeenCalled();
    expect(silenceRun).toHaveBeenCalledWith('explicit-run');
  });

  it('lets cindy_helper update the current session title dynamically', async () => {
    const setCurrentSessionTitle: SetCurrentSessionTitleDeps['setCurrentSessionTitle'] = vi.fn(
      async ({ sessionId, title }) => ({
        ok: true as const,
        sessionId,
        title,
      }),
    );
    const server = createXdtHelperMcpServer(
      {
        setCurrentSessionTitle,
      },
      {
        agentKind: 'codex',
        workingDir: '',
        vendorOptions: {},
      },
    );

    const listed = await tools(server).list_tools.handler({
      category: 'control',
    });
    const listedPayload = parse(listed as never);
    expect(listedPayload).toMatchObject({ ok: true, category: 'control' });
    expect(listedPayload.tools).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'set_current_session_title' })]),
    );

    const withoutCtx = await tools(server).call_tool.handler({
      name: 'set_current_session_title',
      args: { title: 'New title' },
    });
    expect(parse(withoutCtx as never)).toMatchObject({
      ok: false,
      errorCode: 'NO_SESSION_CONTEXT',
    });
    expect(setCurrentSessionTitle).not.toHaveBeenCalled();

    const withCtx = await runWithLiziMcpSessionContext(
      {
        agentKind: 'codex',
        workingDir: '/repo',
        sessionId: 'codex-current-session',
        vendorOptions: {},
      },
      () =>
        tools(server).call_tool.handler({
          name: 'set_current_session_title',
          args: { title: '  PR   #263   首页用量面板缓存与展示  ' },
        }),
    );

    expect(parse(withCtx as never)).toMatchObject({
      ok: true,
      session_id: 'codex-current-session',
      title: 'PR #263 首页用量面板缓存与展示',
    });
    expect(setCurrentSessionTitle).toHaveBeenCalledWith({
      sessionId: 'codex-current-session',
      title: 'PR #263 首页用量面板缓存与展示',
    });

    const autoRename: SetCurrentSessionTitleDeps['setCurrentSessionTitle'] = vi.fn(
      async ({ sessionId }) => ({
        ok: true as const,
        sessionId,
        title: 'Existing Tagged Title',
        skipped: true,
        skipReason: 'tagged' as const,
      }),
    );
    const autoServer = createXdtHelperMcpServer(
      { setCurrentSessionTitle: autoRename },
      { agentKind: 'codex', workingDir: '/repo', sessionId: 'tagged-session', vendorOptions: {} },
    );
    const autoRes = await tools(autoServer).call_tool.handler({
      name: 'set_current_session_title',
      args: { title: 'PR #99 Auto Title', mode: 'auto' },
    });
    expect(autoRename).toHaveBeenCalledWith({
      sessionId: 'tagged-session',
      title: 'PR #99 Auto Title',
      mode: 'auto',
    });
    expect(parse(autoRes as never)).toEqual({
      ok: true,
      session_id: 'tagged-session',
      title: 'Existing Tagged Title',
      skipped: true,
      skip_reason: 'tagged',
    });
  });

  it('requires a dry-run token before batch-renaming sessions', async () => {
    const renameSessions: RenameSessionsDeps['renameSessions'] = vi.fn(
      async ({ changes }: Parameters<RenameSessionsDeps['renameSessions']>[0]) => ({
        ok: true as const,
        changes: changes.map((change) => ({
          sessionId: change.sessionId,
          currentTitle: 'Old title',
          newTitle: change.title,
          workingDir: '/repo',
          updatedAt: '2026-06-23T00:00:00.000Z',
        })),
      }),
    );
    const server = createXdtHelperMcpServer(
      {
        renameSessions,
      },
      {
        agentKind: 'codex',
        workingDir: '',
        vendorOptions: {},
      },
    );

    const listed = await tools(server).list_tools.handler({
      category: 'control',
    });
    expect(parse(listed as never).tools).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'rename_sessions' })]),
    );

    const args = {
      changes: [
        {
          session_id: 'session-1',
          title: '  New   title  ',
          expected_current_title: 'Old title',
        },
      ],
    };
    const preview = await tools(server).call_tool.handler({
      name: 'rename_sessions',
      args,
    });
    const previewPayload = parse(preview as never);
    expect(previewPayload).toMatchObject({
      ok: true,
      dry_run: true,
      changes: [
        {
          session_id: 'session-1',
          current_title: 'Old title',
          new_title: 'New title',
          working_dir: '/repo',
          updated_at: '2026-06-23T00:00:00.000Z',
        },
      ],
    });
    expect(previewPayload.confirmation_token).toEqual(expect.any(String));
    expect(renameSessions).toHaveBeenCalledWith({
      changes: [
        {
          sessionId: 'session-1',
          title: 'New title',
          expectedCurrentTitle: 'Old title',
          expectedUpdatedAt: undefined,
        },
      ],
      dryRun: true,
    });

    const blocked = await tools(server).call_tool.handler({
      name: 'rename_sessions',
      args: { ...args, dry_run: false },
    });
    expect(parse(blocked as never)).toMatchObject({
      ok: false,
      errorCode: 'CONFIRMATION_REQUIRED',
    });
    expect(renameSessions).toHaveBeenCalledTimes(1);

    const unboundWrite = await tools(server).call_tool.handler({
      name: 'rename_sessions',
      args: {
        ...args,
        dry_run: false,
        confirmation_token: previewPayload.confirmation_token,
      },
    });
    expect(parse(unboundWrite as never)).toMatchObject({
      ok: false,
      errorCode: 'NO_SESSION_CONTEXT',
    });
    expect(renameSessions).toHaveBeenCalledTimes(1);

    const applied = await runWithLiziMcpSessionContext(
      {
        agentKind: 'codex',
        workingDir: '/repo',
        sessionId: 'codex-current-session',
        vendorOptions: {},
      },
      () =>
        tools(server).call_tool.handler({
          name: 'rename_sessions',
          args: {
            ...args,
            dry_run: false,
            confirmation_token: previewPayload.confirmation_token,
          },
        }),
    );
    expect(parse(applied as never)).toMatchObject({
      ok: true,
      dry_run: false,
      changes: [{ session_id: 'session-1', new_title: 'New title' }],
    });
    expect(renameSessions).toHaveBeenLastCalledWith({
      changes: [
        {
          sessionId: 'session-1',
          title: 'New title',
          expectedCurrentTitle: 'Old title',
          expectedUpdatedAt: undefined,
        },
      ],
      dryRun: false,
    });
    expect(renameSessions).toHaveBeenCalledTimes(2);

    const explicitUpdatedAtArgs = {
      changes: [
        {
          session_id: 'session-2',
          title: 'Second title',
          expected_updated_at: '2026-06-23T01:00:00.000Z',
        },
      ],
    };
    const explicitUpdatedAtPreview = await tools(server).call_tool.handler({
      name: 'rename_sessions',
      args: explicitUpdatedAtArgs,
    });
    const explicitUpdatedAtPayload = parse(explicitUpdatedAtPreview as never);

    await runWithLiziMcpSessionContext(
      {
        agentKind: 'codex',
        workingDir: '/repo',
        sessionId: 'codex-current-session',
        vendorOptions: {},
      },
      () => tools(server).call_tool.handler({
        name: 'rename_sessions',
        args: {
          ...explicitUpdatedAtArgs,
          dry_run: false,
          confirmation_token: explicitUpdatedAtPayload.confirmation_token,
        },
      }),
    );

    expect(renameSessions).toHaveBeenLastCalledWith({
      changes: [
        {
          sessionId: 'session-2',
          title: 'Second title',
          expectedCurrentTitle: 'Old title',
          expectedUpdatedAt: '2026-06-23T01:00:00.000Z',
        },
      ],
      dryRun: false,
    });
  });

  it('binds rename_sessions writes to the title returned by the dry run', async () => {
    const renameSessions: RenameSessionsDeps['renameSessions'] = vi.fn(
      async ({ changes, dryRun }: Parameters<RenameSessionsDeps['renameSessions']>[0]) => ({
        ok: true as const,
        changes: changes.map((change) => ({
          sessionId: change.sessionId,
          currentTitle: dryRun ? 'Preview title' : 'Renamed elsewhere',
          newTitle: change.title,
          workingDir: '/repo',
          updatedAt: '2026-06-23T00:00:00.000Z',
        })),
      }),
    );
    const server = createXdtHelperMcpServer(
      { renameSessions },
      {
        agentKind: 'codex',
        workingDir: '',
        vendorOptions: {},
      },
    );

    const args = {
      changes: [
        {
          session_id: 'session-1',
          title: 'New title',
        },
      ],
    };
    const preview = await tools(server).call_tool.handler({
      name: 'rename_sessions',
      args,
    });
    const previewPayload = parse(preview as never);

    await runWithLiziMcpSessionContext(
      {
        agentKind: 'codex',
        workingDir: '/repo',
        sessionId: 'codex-current-session',
        vendorOptions: {},
      },
      () =>
        tools(server).call_tool.handler({
          name: 'rename_sessions',
          args: {
            ...args,
            dry_run: false,
            confirmation_token: previewPayload.confirmation_token,
          },
        }),
    );

    expect(renameSessions).toHaveBeenCalledTimes(2);
    expect(renameSessions).toHaveBeenLastCalledWith({
      changes: [
        {
          sessionId: 'session-1',
          title: 'New title',
          expectedCurrentTitle: 'Preview title',
          expectedUpdatedAt: undefined,
        },
      ],
      dryRun: false,
    });
  });

  it('rejects caller-forged rename_sessions confirmation tokens', async () => {
    const renameSessions: RenameSessionsDeps['renameSessions'] = vi.fn(
      async ({ changes }: Parameters<RenameSessionsDeps['renameSessions']>[0]) => ({
        ok: true as const,
        changes: changes.map((change) => ({
          sessionId: change.sessionId,
          currentTitle: 'Forged title',
          newTitle: change.title,
          workingDir: '/repo',
          updatedAt: '2026-06-23T00:00:00.000Z',
        })),
      }),
    );
    const server = createXdtHelperMcpServer(
      { renameSessions },
      {
        agentKind: 'codex',
        workingDir: '',
        vendorOptions: {},
      },
    );
    const args = {
      changes: [
        {
          session_id: 'session-1',
          title: 'New title',
        },
      ],
    };
    const payload = {
      v: 1,
      changes: [
        {
          sessionId: 'session-1',
          title: 'New title',
          expectedCurrentTitle: null,
          expectedUpdatedAt: null,
          approvedCurrentTitle: 'Forged title',
        },
      ],
    };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const forgedToken = `v1.${encoded}.${createHash('sha256').update(encoded).digest('hex').slice(0, 24)}`;

    const result = await runWithLiziMcpSessionContext(
      {
        agentKind: 'codex',
        workingDir: '/repo',
        sessionId: 'codex-current-session',
        vendorOptions: {},
      },
      () =>
        tools(server).call_tool.handler({
          name: 'rename_sessions',
          args: {
            ...args,
            dry_run: false,
            confirmation_token: forgedToken,
          },
        }),
    );

    expect(parse(result as never)).toMatchObject({
      ok: false,
      errorCode: 'CONFIRMATION_REQUIRED',
    });
    expect(renameSessions).not.toHaveBeenCalled();
  });

  it('does not turn a null preview title into an empty-string precondition', async () => {
    const renameSessions: RenameSessionsDeps['renameSessions'] = vi.fn(
      async ({ changes, dryRun }: Parameters<RenameSessionsDeps['renameSessions']>[0]) => ({
        ok: true as const,
        changes: changes.map((change) => ({
          sessionId: change.sessionId,
          currentTitle: dryRun ? null : 'Renamed elsewhere',
          newTitle: change.title,
          workingDir: '/repo',
          updatedAt: '2026-06-23T00:00:00.000Z',
        })),
      }),
    );
    const server = createXdtHelperMcpServer(
      { renameSessions },
      {
        agentKind: 'codex',
        workingDir: '',
        vendorOptions: {},
      },
    );
    const args = {
      changes: [
        {
          session_id: 'session-1',
          title: 'New title',
        },
      ],
    };
    const preview = await tools(server).call_tool.handler({
      name: 'rename_sessions',
      args,
    });
    const previewPayload = parse(preview as never);

    await runWithLiziMcpSessionContext(
      {
        agentKind: 'codex',
        workingDir: '/repo',
        sessionId: 'codex-current-session',
        vendorOptions: {},
      },
      () =>
        tools(server).call_tool.handler({
          name: 'rename_sessions',
          args: {
            ...args,
            dry_run: false,
            confirmation_token: previewPayload.confirmation_token,
          },
        }),
    );

    expect(renameSessions).toHaveBeenCalledTimes(2);
    expect(renameSessions).toHaveBeenLastCalledWith({
      changes: [
        {
          sessionId: 'session-1',
          title: 'New title',
          expectedCurrentTitle: undefined,
          expectedUpdatedAt: undefined,
        },
      ],
      dryRun: false,
    });
  });

  it('lets cindy_orca resolve a Codex session id from AsyncLocalStorage', async () => {
    const startTeam = vi.fn(async () => ({
      ok: true as const,
      teamId: 'team-1',
      workerPermissionMode: 'auto' as const,
    }));
    const deps: OrcaMcpDeps = createOrcaDeps({
      startTeam,
    });
    const server = createOrcaMcpServer(deps, {
      agentKind: 'codex',
      workingDir: '',
      vendorOptions: {},
    });

    const withoutCtx = await tools(server).start_team.handler({});
    expect(parse(withoutCtx as never)).toMatchObject({
      ok: false,
      errorCode: 'LEAD_NOT_SUPPORTED',
    });

    const withCtx = await runWithLiziMcpSessionContext(
      {
        agentKind: 'codex',
        workingDir: '/repo',
        sessionId: 'codex-lead-session',
        vendorOptions: {},
      },
      () => tools(server).start_team.handler({}),
    );

    expect(parse(withCtx as never)).toMatchObject({
      ok: true,
      team_id: 'team-1',
    });
    expect(startTeam).toHaveBeenCalledWith({
      leadSessionId: 'codex-lead-session',
    });
  });

  it('requires cindy_orca external worker controls to resolve caller session context', async () => {
    const deps: OrcaMcpDeps = createOrcaDeps();
    const server = createOrcaMcpServer(deps, {
      agentKind: 'codex',
      workingDir: '',
      vendorOptions: {},
    });

    const withoutSendCtx = await tools(server).send_to_worker.handler({
      target_session_id: 'worker-session-1',
      message: 'hello',
    });
    const withoutIdleCtx = await tools(server).idle_worker.handler({
      worker_id: 'worker-1',
    });
    const withoutInterruptCtx = await tools(server).interrupt_worker.handler({
      target_session_id: 'worker-session-1',
      message: 'replace current work',
    });
    const withoutArchiveCtx = await tools(server).archive_worker.handler({
      worker_id: 'worker-1',
    });
    const withoutSteerQueuedCtx = await tools(server).steer_queued_message.handler({
      queued_message_id: 'queued-1',
    });
    const withoutMoveQueuedCtx = await tools(server).move_queued_message.handler({
      queued_message_id: 'queued-1',
      position: 0,
    });

    expect(parse(withoutSendCtx as never)).toMatchObject({
      ok: false,
      errorCode: 'LEAD_NOT_SUPPORTED',
    });
    expect(parse(withoutIdleCtx as never)).toMatchObject({
      ok: false,
      errorCode: 'LEAD_NOT_SUPPORTED',
    });
    expect(parse(withoutInterruptCtx as never)).toMatchObject({
      ok: false,
      errorCode: 'LEAD_NOT_SUPPORTED',
    });
    expect(parse(withoutArchiveCtx as never)).toMatchObject({
      ok: false,
      errorCode: 'LEAD_NOT_SUPPORTED',
    });
    expect(parse(withoutSteerQueuedCtx as never)).toMatchObject({
      ok: false,
      errorCode: 'LEAD_NOT_SUPPORTED',
    });
    expect(parse(withoutMoveQueuedCtx as never)).toMatchObject({
      ok: false,
      errorCode: 'LEAD_NOT_SUPPORTED',
    });
    expect(deps.steerWorkerQueuedMessage).not.toHaveBeenCalled();
    expect(deps.moveWorkerQueuedMessage).not.toHaveBeenCalled();
    expect(deps.sendToWorker).not.toHaveBeenCalled();
    expect(deps.interruptWorker).not.toHaveBeenCalled();
    expect(deps.idleWorker).not.toHaveBeenCalled();
    expect(deps.archiveWorker).not.toHaveBeenCalled();

    await runWithLiziMcpSessionContext(
      {
        agentKind: 'codex',
        workingDir: '/repo',
        sessionId: 'codex-lead-session',
        vendorOptions: {},
      },
      async () => {
        await tools(server).send_to_worker.handler({
          target_session_id: 'worker-session-1',
          message: 'hello',
        });
        await tools(server).interrupt_worker.handler({
          target_session_id: 'worker-session-1',
          message: 'replace current work',
        });
        await tools(server).idle_worker.handler({
          worker_id: 'worker-1',
        });
        await tools(server).archive_worker.handler({
          worker_id: 'worker-1',
        });
      },
    );

    expect(deps.sendToWorker).toHaveBeenCalledWith({
      callerLeadSessionId: 'codex-lead-session',
      targetSessionId: 'worker-session-1',
      message: 'hello',
    });
    expect(deps.interruptWorker).toHaveBeenCalledWith({
      callerLeadSessionId: 'codex-lead-session',
      targetSessionId: 'worker-session-1',
      message: 'replace current work',
    });
    expect(deps.idleWorker).toHaveBeenCalledWith({
      callerLeadSessionId: 'codex-lead-session',
      workerId: 'worker-1',
    });
    expect(deps.archiveWorker).toHaveBeenCalledWith({
      callerLeadSessionId: 'codex-lead-session',
      workerId: 'worker-1',
    });
  });

  it.each([
    { activity_phase: 'needs-interaction', waiting_for_user: true, interaction_kind: 'permission' },
    { activity_phase: 'running', waiting_for_user: false, interaction_kind: null },
    {},
  ])('routes cindy_orca diagnostic tools and preserves activity %j through the current lead context', async (activity) => {
    const deps = createOrcaDeps({
      getWorkspaceInfo: vi.fn(async () => ({
        ok: true as const,
        workflow: {
          workflow_id: 'team-1',
          lead_session_id: 'codex-lead-session',
          status: 'active',
        },
        ui_capacity: 1,
        worker_count: 1,
        workers: [{
          worker_id: 'worker-1',
          session_id: 'worker-session-1',
          status: 'done',
          session_status: 'not_running',
          idle_ms: 123,
          restored_from_storage: true,
          is_working: false,
          will_queue: true,
          queued_count: 0,
          queue_paused: true,
          label: 'dev',
          role: 'developer',
          agent_kind: 'codex' as const,
          model: 'gpt-5.5',
          effort: 'high',
          focused: true,
          working_dir: '/repo',
        }],
      })),
      getWorkerStatus: vi.fn(async () => ({
        ok: true as const,
        worker_id: 'worker-1',
        session_id: 'worker-session-1',
        status: 'done',
        session_status: 'not_running',
        idle_ms: 123,
        restored_from_storage: true,
        ...activity,
      })),
      readWorker: vi.fn(async () => ({
        ok: true as const,
        worker_id: 'worker-1',
        session_id: 'worker-session-1',
        status: 'done',
        session_status: 'not_running',
        idle_ms: 0,
        restored_from_storage: true,
        result: 'done output',
        turnError: null,
        ...activity,
      })),
    });
    const server = createOrcaMcpServer(deps, {
      agentKind: 'codex',
      workingDir: '',
      vendorOptions: {},
    });

    const withoutCtx = await tools(server).get_workspace_info.handler({});
    expect(parse(withoutCtx as never)).toMatchObject({
      ok: false,
      errorCode: 'LEAD_NOT_SUPPORTED',
    });

    for (const name of ['worker_status', 'read_worker']) {
      expect(parse(await tools(server)[name]!.handler({ worker_id: 'worker-1' }) as never)).toMatchObject({
        ok: false,
        errorCode: 'LEAD_NOT_SUPPORTED',
      });
    }
    expect(deps.getWorkerStatus).not.toHaveBeenCalled();
    expect(deps.readWorker).not.toHaveBeenCalled();

    await runWithLiziMcpSessionContext(
      {
        agentKind: 'codex',
        workingDir: '/repo',
        sessionId: 'codex-lead-session',
        vendorOptions: {},
      },
      async () => {
        const workspace = parse(await tools(server).get_workspace_info.handler({}) as never);
        expect(workspace).toMatchObject({
          ok: true,
          workflow: {
            workflow_id: 'team-1',
            lead_session_id: 'codex-lead-session',
            status: 'active',
          },
          ui_capacity: 1,
          worker_count: 1,
          workers: [{
            worker_id: 'worker-1',
            session_id: 'worker-session-1',
            session_status: 'not_running',
            restored_from_storage: true,
            queued_count: 0,
            queue_paused: true,
            working_dir: '/repo',
          }],
        });
        expect(tools(server).get_workspace_info.description).toContain(
          'including whether each worker queue is paused',
        );

        const status = parse(await tools(server).worker_status.handler({ worker_id: 'worker-1' }) as never);
        expect(status).toMatchObject({
          ok: true,
          worker_id: 'worker-1',
          session_id: 'worker-session-1',
          status: 'done',
          session_status: 'not_running',
          idle_ms: 123,
          restored_from_storage: true,
          activity_phase: activity.activity_phase ?? null,
          waiting_for_user: activity.waiting_for_user ?? null,
          interaction_kind: activity.interaction_kind ?? null,
        });

        const output = parse(await tools(server).read_worker.handler({ worker_id: 'worker-1' }) as never);
        expect(output).toMatchObject({
          ok: true,
          worker_id: 'worker-1',
          session_id: 'worker-session-1',
          status: 'done',
          session_status: 'not_running',
          result: 'done output',
          activity_phase: activity.activity_phase ?? null,
          waiting_for_user: activity.waiting_for_user ?? null,
          interaction_kind: activity.interaction_kind ?? null,
        });
      },
    );

    expect(deps.getWorkspaceInfo).toHaveBeenCalledWith({ leadSessionId: 'codex-lead-session' });
    expect(deps.getWorkerStatus).toHaveBeenCalledWith({
      leadSessionId: 'codex-lead-session',
      workerId: 'worker-1',
    });
    expect(deps.readWorker).toHaveBeenCalledWith({
      leadSessionId: 'codex-lead-session',
      workerId: 'worker-1',
    });
  });

  it('isolates concurrent shared Orca servers on the same deps across distinct sessions', async () => {
    const deps = createOrcaDeps({
      getWorkspaceInfo: vi.fn<OrcaMcpDeps['getWorkspaceInfo']>(async ({ leadSessionId }) => ({
        ok: true,
        workflow: {
          workflow_id: `team-${leadSessionId}`,
          lead_session_id: leadSessionId,
          status: 'active',
        },
        ui_capacity: 2,
        worker_count: leadSessionId === 'lead-a' ? 1 : 2,
        workers: [],
      })),
    });
    const serverA = createOrcaMcpServer(deps, {
      agentKind: 'claude-code',
      workingDir: '/repo-a',
      sessionId: 'lead-a',
    });
    const serverB = createOrcaMcpServer(deps, {
      agentKind: 'codex',
      workingDir: '/repo-b',
      sessionId: 'lead-b',
    });

    const [resA, resB] = await Promise.all([
      tools(serverA).get_workspace_info.handler({}) as Promise<never>,
      tools(serverB).get_workspace_info.handler({}) as Promise<never>,
    ]);
    expect(parse(resA)).toMatchObject({ ok: true, worker_count: 1 });
    expect(parse(resB)).toMatchObject({ ok: true, worker_count: 2 });
    expect(deps.getWorkspaceInfo).toHaveBeenCalledWith({ leadSessionId: 'lead-a' });
    expect(deps.getWorkspaceInfo).toHaveBeenCalledWith({ leadSessionId: 'lead-b' });
  });

  it('clears systemGhostRosterPrompt when getSessionContext returns undefined', () => {
    const fallback: LiziMcpSessionContext = {
      agentKind: 'pi',
      workingDir: '/repo',
      sessionId: 'sess-1',
      systemGhostRosterPrompt: '<ghost-roster>\n{"id":"art"}\n</ghost-roster>',
      getSessionContext: () => undefined,
    };
    const resolved = resolveLiziMcpSessionContext(fallback);
    expect(resolved.workingDir).toBe('');
    expect(resolved.systemGhostRosterPrompt).toBeUndefined();
  });
});
