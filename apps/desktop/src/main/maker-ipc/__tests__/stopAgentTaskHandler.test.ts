import { describe, expect, it, vi } from 'vitest';
import { piSubagentRuntimeOwnerId, type PiSubagentRunStatus } from '@cindy/maker-core/pi-subagent-runs';

import { createIpcError } from '../../../shared/ipc-errors';
import { MAKER_INVOKE } from '../channels';
import { registerStopAgentTaskHandler } from '../stopAgentTaskHandler';
import { registerStopWorkflowAgentHandler } from '../stopWorkflowAgentHandler';
import { createPiSubagentControl } from '../piSubagentControlCore';
import { IpcHarness } from './helpers/ipcHarness';

describe('stop agent task IPC handler', () => {
  it('validates sessionId and taskId before touching the session', async () => {
    const harness = new IpcHarness();
    const getLiveSession = vi.fn();
    registerStopAgentTaskHandler(harness, { getLiveSession });

    await expect(
      harness.invoke(MAKER_INVOKE.STOP_AGENT_TASK, undefined, 'task-1'),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(
      harness.invoke(MAKER_INVOKE.STOP_AGENT_TASK, 'session-1', ''),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(getLiveSession).not.toHaveBeenCalled();
  });

  it('stops the named task on the live session', async () => {
    const harness = new IpcHarness();
    const stopBackgroundTask = vi.fn().mockResolvedValue(undefined);
    registerStopAgentTaskHandler(harness, {
      getLiveSession: vi.fn(() => ({ stopBackgroundTask })),
    });

    await expect(
      harness.invoke(MAKER_INVOKE.STOP_AGENT_TASK, 'session-1', 'task-1'),
    ).resolves.toEqual({ ok: true });
    expect(stopBackgroundTask).toHaveBeenCalledWith('task-1');
  });

  it('is idempotent when neither a live session nor a detached task is found', async () => {
    const harness = new IpcHarness();
    registerStopAgentTaskHandler(harness, { getLiveSession: vi.fn(() => undefined) });

    await expect(
      harness.invoke(MAKER_INVOKE.STOP_AGENT_TASK, 'session-1', 'task-1'),
    ).resolves.toEqual({ ok: true });
  });

  it('stops a detached task even when its parent session handle is unloaded', async () => {
    const harness = new IpcHarness();
    const stopDetachedTask = vi.fn().mockResolvedValue(true);
    registerStopAgentTaskHandler(harness, {
      getLiveSession: vi.fn(() => undefined),
      stopDetachedTask,
    });

    await expect(
      harness.invoke(MAKER_INVOKE.STOP_AGENT_TASK, 'session-1', 'task-1'),
    ).resolves.toEqual({ ok: true });
    expect(stopDetachedTask).toHaveBeenCalledWith('session-1', 'task-1');
  });

  it('prefers an exact detached PI task after the live session switched harnesses', async () => {
    const harness = new IpcHarness();
    const stopDetachedTask = vi.fn().mockResolvedValue(true);
    const stopBackgroundTask = vi.fn().mockResolvedValue(undefined);
    registerStopAgentTaskHandler(harness, {
      getLiveSession: vi.fn(() => ({ stopBackgroundTask })),
      stopDetachedTask,
    });

    await expect(
      harness.invoke(MAKER_INVOKE.STOP_AGENT_TASK, 'session-1', 'old-pi-task'),
    ).resolves.toEqual({ ok: true });
    expect(stopDetachedTask).toHaveBeenCalledWith('session-1', 'old-pi-task');
    expect(stopBackgroundTask).not.toHaveBeenCalled();
  });

  it('surfaces a detached-fallback refusal instead of relabelling it INTERNAL', async () => {
    // The fallback enumerates durable runs out of a shared pi-agent-home, so it
    // can find one another live instance owns. Its refusal is a user-facing
    // verdict and must reach the UI with its own code.
    const harness = new IpcHarness();
    const stopBackgroundTask = vi.fn().mockResolvedValue(undefined);
    registerStopAgentTaskHandler(harness, {
      getLiveSession: vi.fn(() => ({ stopBackgroundTask })),
      stopDetachedTask: vi.fn(async () => {
        throw createIpcError(
          'PRECONDITION_FAILED',
          'This Subagent run belongs to another running Cindy instance.',
        );
      }),
    });

    await expect(
      harness.invoke(MAKER_INVOKE.STOP_AGENT_TASK, 'session-1', 'task-1'),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    // A refused stop must not silently fall through to the live handle either.
    expect(stopBackgroundTask).not.toHaveBeenCalled();
  });

  it('maps NotSupportedError to UNSUPPORTED_CAPABILITY', async () => {
    const harness = new IpcHarness();
    const err = new Error('stopBackgroundTask not supported');
    err.name = 'NotSupportedError';
    registerStopAgentTaskHandler(harness, {
      getLiveSession: vi.fn(() => ({ stopBackgroundTask: vi.fn().mockRejectedValue(err) })),
    });

    await expect(
      harness.invoke(MAKER_INVOKE.STOP_AGENT_TASK, 'session-1', 'task-1'),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('maps plain "not supported" failures (old SDK / old remote daemon) to UNSUPPORTED_CAPABILITY', async () => {
    const harness = new IpcHarness();
    registerStopAgentTaskHandler(harness, {
      getLiveSession: vi.fn(() => ({
        stopBackgroundTask: vi
          .fn()
          .mockRejectedValue(new Error('stopTask is not supported by the current Claude SDK or remote daemon')),
      })),
    });

    await expect(
      harness.invoke(MAKER_INVOKE.STOP_AGENT_TASK, 'session-1', 'task-1'),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('maps other failures to INTERNAL', async () => {
    const harness = new IpcHarness();
    registerStopAgentTaskHandler(harness, {
      getLiveSession: vi.fn(() => ({
        stopBackgroundTask: vi.fn().mockRejectedValue(new Error('rpc timeout')),
      })),
    });

    await expect(
      harness.invoke(MAKER_INVOKE.STOP_AGENT_TASK, 'session-1', 'task-1'),
    ).rejects.toMatchObject({ code: 'INTERNAL' });
  });
});

/**
 * 测试价值(unit):经真实 IPC handler 验证 Workflow 单停的参数、归属和错误结果。
 * 保护用户主动停止一个 Agent 时不误停其它 Agent,也不把旧能力/失败伪装成成功。
 * 现有顶层停止用例不覆盖新通道;最小失败输入是缺 agentId、跨 scope id 和不支持。
 */
describe('stop workflow agent IPC handler', () => {
  // Electron security §5: a rejected sender cannot reach the session lookup.
  it('rejects an unauthorized caller before looking up the session', async () => {
    const harness = new IpcHarness();
    const getLiveSession = vi.fn();
    const rejection = new Error('untrusted sender');
    registerStopWorkflowAgentHandler(harness, {
      assertCaller: () => { throw rejection; },
      getLiveSession,
    });

    await expect(
      harness.invoke(MAKER_INVOKE.STOP_WORKFLOW_AGENT, 'session-1', 'wf-1', 'agent-1'),
    ).rejects.toBe(rejection);
    expect(getLiveSession).not.toHaveBeenCalled();
  });

  it('validates all three ids before looking up a session', async () => {
    const harness = new IpcHarness();
    const getLiveSession = vi.fn();
    registerStopWorkflowAgentHandler(harness, { assertCaller: vi.fn(), getLiveSession });

    for (const args of [
      ['', 'wf-1', 'agent-1'],
      ['session-1', '', 'agent-1'],
      ['session-1', 'wf-1', ''],
      ['session-1', 'wf-1', 'x'.repeat(257)],
    ]) {
      await expect(
        harness.invoke(MAKER_INVOKE.STOP_WORKFLOW_AGENT, ...args),
      ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    }
    expect(getLiveSession).not.toHaveBeenCalled();
  });

  it('passes the exact workflow and agent ids to the live session', async () => {
    const harness = new IpcHarness();
    const stopWorkflowAgent = vi.fn().mockResolvedValue(undefined);
    registerStopWorkflowAgentHandler(harness, {
      assertCaller: vi.fn(),
      getLiveSession: vi.fn(() => ({ stopWorkflowAgent })),
    });

    await expect(
      harness.invoke(MAKER_INVOKE.STOP_WORKFLOW_AGENT, 'session-1', 'wf-1', 'agent-1'),
    ).resolves.toEqual({ ok: true });
    expect(stopWorkflowAgent).toHaveBeenCalledWith('wf-1', 'agent-1');
  });

  it('is idempotent when the owning process is no longer loaded', async () => {
    const harness = new IpcHarness();
    registerStopWorkflowAgentHandler(harness, { assertCaller: vi.fn(), getLiveSession: vi.fn(() => undefined) });

    await expect(
      harness.invoke(MAKER_INVOKE.STOP_WORKFLOW_AGENT, 'session-1', 'wf-1', 'agent-1'),
    ).resolves.toEqual({ ok: true });
  });

  it('distinguishes unsupported capability from a failed stop', async () => {
    const unsupported = new Error('stopWorkflowAgent not supported');
    unsupported.name = 'NotSupportedError';
    const harness = new IpcHarness();
    const stopWorkflowAgent = vi.fn()
      .mockRejectedValueOnce(unsupported)
      .mockRejectedValueOnce(new Error('rpc timeout'));
    registerStopWorkflowAgentHandler(harness, {
      assertCaller: vi.fn(),
      getLiveSession: vi.fn(() => ({ stopWorkflowAgent })),
    });

    await expect(
      harness.invoke(MAKER_INVOKE.STOP_WORKFLOW_AGENT, 'session-1', 'wf-1', 'agent-1'),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(
      harness.invoke(MAKER_INVOKE.STOP_WORKFLOW_AGENT, 'session-1', 'wf-1', 'agent-1'),
    ).rejects.toMatchObject({ code: 'INTERNAL' });
  });
});

describe('shared Pi subagent control', () => {
  const activeRun: PiSubagentRunStatus = {
    version: 1, runId: 'run-1', taskId: 'task-1', parentSessionId: 'session-1',
    runnerInstanceId: 'runner-1', state: 'running', startedAt: 1, updatedAt: 1,
    tasks: [{ childId: 'child-1', sessionId: 'session-1', agent: 'pi', status: 'running' }],
  };

  it('refuses control and exact stop when another live process owns the run', async () => {
    const ownedElsewhere = { ...activeRun,
      runtimeOwnerId: piSubagentRuntimeOwnerId(process.pid, 'other-instance') };
    const controlRuns = vi.fn(async () => 1);
    const control = createPiSubagentControl({
      getUserDataDir: () => '/fixture', getLiveSession: () => undefined,
      hostPid: -1, listRuns: async () => [ownedElsewhere], controlRuns,
    });
    await expect(control.control({ sessionId: 'session-1', taskId: 'task-1',
      action: 'steer', message: 'continue' })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(control.stopDetachedTask('session-1', 'task-1'))
      .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(controlRuns).not.toHaveBeenCalled();
  });

  /* Test value (engineering-conventions §3.2): control service used by both launchers,
   * observable mailboxes/resume calls; old code had no shared owner fence. A single
   * account switch after discovery is the minimal stale-write case. Tier: unit. */
  it('refuses a mailbox write when the account changes after run discovery', async () => {
    let owner = 'first';
    const controlRuns = vi.fn(async () => 1);
    const control = createPiSubagentControl({
      getUserDataDir: () => '/fixture', getLiveSession: () => undefined,
      captureWriteAuthority: () => { const captured = owner; return () => {
        if (owner !== captured) throw createIpcError('PRECONDITION_FAILED', 'owner changed');
      }; },
      listRuns: async () => { owner = 'second'; return [activeRun]; }, controlRuns,
    });
    await expect(control.control({ sessionId: 'session-1', taskId: 'task-1',
      action: 'steer', message: 'continue' })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(controlRuns).not.toHaveBeenCalled();
  });

  it('checks account ownership again beside the mailbox write', async () => {
    let owner = 'first';
    let writes = 0;
    const control = createPiSubagentControl({
      getUserDataDir: () => '/fixture', getLiveSession: () => undefined,
      captureWriteAuthority: () => { const captured = owner; return () => {
        if (owner !== captured) throw createIpcError('PRECONDITION_FAILED', 'owner changed');
      }; },
      listRuns: async () => [activeRun],
      controlRuns: async (_root, _runId, _action, options) => {
        owner = 'second';
        if (!options?.beforeMailboxWrite) throw new Error('missing account write fence');
        options.beforeMailboxWrite();
        writes++;
        return 1;
      },
    });
    await expect(control.control({ sessionId: 'session-1', taskId: 'task-1',
      action: 'follow_up', message: 'continue' })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(writes).toBe(0);
  });

  it('keeps a settled exact-stop receipt if the account changes after the write', async () => {
    let owner = 'first';
    const control = createPiSubagentControl({
      getUserDataDir: () => '/fixture', getLiveSession: () => undefined,
      captureWriteAuthority: () => { const captured = owner; return () => {
        if (owner !== captured) throw createIpcError('PRECONDITION_FAILED', 'owner changed');
      }; },
      listRuns: async () => [activeRun],
      controlRuns: async (_root, _runId, _action, options) => {
        if (!options?.beforeMailboxWrite) throw new Error('missing account write fence');
        options.beforeMailboxWrite();
        owner = 'second';
        return 1;
      },
    });
    await expect(control.stopDetachedTask('session-1', 'task-1')).resolves.toBe(true);
  });

  it('resumes a terminal child through its loaded Pi parent', async () => {
    const resumeBackgroundTask = vi.fn(async () => undefined);
    const controlRuns = vi.fn(async () => 1);
    const control = createPiSubagentControl({
      getUserDataDir: () => '/fixture',
      getLiveSession: () => ({ agentKind: 'pi', resumeBackgroundTask,
        stopBackgroundTask: vi.fn(async () => undefined) }),
      listRuns: async () => [{ ...activeRun, state: 'completed' }], controlRuns,
    });
    await expect(control.control({ sessionId: 'session-1', taskId: 'task-1',
      childId: 'child-1', action: 'resume', message: 'continue' }))
      .resolves.toEqual({ ok: true, controlled: 1 });
    expect(resumeBackgroundTask).toHaveBeenCalledWith('task-1', 'continue', 'child-1', expect.any(Function));
    expect(controlRuns).not.toHaveBeenCalled();
  });

  /* Test value (engineering-conventions §3.2): the shared control entry must
   * carry the captured profile owner through an async Pi resume. An already
   * loaded terminal child plus a Desktop hold after dispatch is the minimal
   * stale-spawn case; the existing mailbox test only covers active runs.
   * Tier: unit, using the existing in-process control fixture. */
  it('rejects resume when the profile is taken after control dispatch', async () => {
    let held = false;
    let spawned = false;
    const control = createPiSubagentControl({
      getUserDataDir: () => '/fixture',
      getLiveSession: () => ({ agentKind: 'pi', stopBackgroundTask: vi.fn(async () => undefined),
        resumeBackgroundTask: async (_taskId, _message, _childId, assertCurrent) => {
          held = true;
          assertCurrent?.();
          spawned = true;
        } }),
      captureWriteAuthority: () => () => {
        if (held) throw createIpcError('PRECONDITION_FAILED', 'profile held');
      },
      listRuns: async () => [{ ...activeRun, state: 'completed' }],
    });
    await expect(control.control({ sessionId: 'session-1', taskId: 'task-1',
      action: 'resume', message: 'continue' }))
      .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(spawned).toBe(false);
  });
});
