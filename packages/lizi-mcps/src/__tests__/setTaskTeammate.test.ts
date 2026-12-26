import { expect, it, vi } from 'vitest';

import { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { registerSetTaskTeammateTool, type SetTaskTeammateCallback } from '../xdt-helper/set_task_teammate.js';

function parse(result: { content: Array<{ type: string; text?: string }> }) {
  const block = result.content[0];
  if (block?.type !== 'text' || typeof block.text !== 'string') throw new Error('text expected');
  return JSON.parse(block.text) as Record<string, unknown>;
}

it('discloses that the assigned teammate can search task history', () => {
  const registry = new XdtHelperToolRegistry();
  registerSetTaskTeammateTool(registry, {
    getSessionContext: () => ({ sessionId: 'caller', agentKind: 'claude-code', workingDir: '/repo' }),
    setTaskTeammate: vi.fn(),
  });
  expect(registry.get('set_task_teammate')?.description).toContain('挂靠后该伙伴可检索此任务的历史记录');
});

it('attaches and detaches tasks using explicit session_ids or caller sessionId', async () => {
  const setTaskTeammate = vi.fn<SetTaskTeammateCallback>(async ({ sessionIds, teammateId }) => ({
    ok: true as const,
    botId: teammateId,
    updatedSessionIds: sessionIds,
    unchangedSessionIds: [],
  }));
  const registry = new XdtHelperToolRegistry();
  registerSetTaskTeammateTool(registry, {
    getSessionContext: () => ({ sessionId: 'current-task', agentKind: 'claude-code', workingDir: '/repo' }),
    setTaskTeammate,
  });

  expect(parse(await registry.call('set_task_teammate', { teammate_id: 'bot-1' }))).toMatchObject({
    ok: true,
    teammate_id: 'bot-1',
    updated_session_ids: ['current-task'],
  });
  expect(setTaskTeammate).toHaveBeenLastCalledWith({
    callerSessionId: 'current-task',
    sessionIds: ['current-task'],
    teammateId: 'bot-1',
  });

  expect(parse(await registry.call('set_task_teammate', {
    teammate_id: null,
    session_ids: ['task-a', 'task-b'],
  }))).toMatchObject({
    ok: true,
    teammate_id: null,
    updated_session_ids: ['task-a', 'task-b'],
  });
  expect(setTaskTeammate).toHaveBeenLastCalledWith({
    callerSessionId: 'current-task',
    sessionIds: ['task-a', 'task-b'],
    teammateId: null,
  });
});

it('rejects remote, missing context, plugin callers without session_ids, and forwards callback failures', async () => {
  const setTaskTeammate = vi.fn<SetTaskTeammateCallback>(async () => ({
    ok: false as const,
    errorCode: 'PRECONDITION_FAILED',
    message: 'cannot attach bot session',
  }));

  const remoteRegistry = new XdtHelperToolRegistry();
  registerSetTaskTeammateTool(remoteRegistry, {
    getSessionContext: () => ({ sessionId: 's1', remoteHostId: 'ssh-1', agentKind: 'claude-code', workingDir: '/repo' }),
    setTaskTeammate,
  });
  expect(parse(await remoteRegistry.call('set_task_teammate', { teammate_id: 'bot-1' }))).toMatchObject({
    ok: false,
    errorCode: 'LOCAL_SESSION_REQUIRED',
  });

  const unboundRegistry = new XdtHelperToolRegistry();
  registerSetTaskTeammateTool(unboundRegistry, {
    getSessionContext: () => ({ agentKind: 'claude-code', workingDir: '/repo' }),
    setTaskTeammate,
  });
  expect(parse(await unboundRegistry.call('set_task_teammate', { teammate_id: 'bot-1' }))).toMatchObject({
    ok: false,
    errorCode: 'NO_SESSION_CONTEXT',
  });

  const pluginRegistry = new XdtHelperToolRegistry();
  registerSetTaskTeammateTool(pluginRegistry, {
    getSessionContext: () => ({ hostCaller: { kind: 'plugin', pluginId: 'p1', sessionId: 'ps1' } as never, agentKind: 'claude-code', workingDir: '/repo' }),
    setTaskTeammate,
  });
  expect(parse(await pluginRegistry.call('set_task_teammate', { teammate_id: 'bot-1' }))).toMatchObject({
    ok: false,
    errorCode: 'INVALID_ARGS',
  });

  const localRegistry = new XdtHelperToolRegistry();
  registerSetTaskTeammateTool(localRegistry, {
    getSessionContext: () => ({ sessionId: 's1', agentKind: 'claude-code', workingDir: '/repo' }),
    setTaskTeammate,
  });
  expect(parse(await localRegistry.call('set_task_teammate', { teammate_id: 'bot-1' }))).toMatchObject({
    ok: false,
    errorCode: 'PRECONDITION_FAILED',
    data: { hint: 'cannot attach bot session' },
  });
});
