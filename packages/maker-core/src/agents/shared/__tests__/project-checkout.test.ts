import { describe, expect, it, vi } from 'vitest';
import type { AgentSessionHandle } from '../../base-agent.js';
import type { AgentEvent } from '../../../types/events.js';
import { withProjectCheckout } from '../project-checkout.js';

function createFakeHandle(
  id: string,
  onSend?: (message: Parameters<AgentSessionHandle['send']>[0]) => void,
  agentKind: AgentSessionHandle['agentKind'] = 'codex',
): AgentSessionHandle {
  return {
    id,
    agentKind,
    model: 'test',
    async send(message) {
      onSend?.(message);
    },
    async steer() {},
    async abort() {},
    async close() {},
    setInteractionResolver() {},
    async *events(): AsyncGenerator<AgentEvent> {
      yield { type: 'done', data: {} };
    },
    getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
  };
}

describe('withProjectCheckout activation failure reporting', () => {
  it('propagates the git failure summary and incomplete checkout warning without resuming into the directory', async () => {
    const activationError =
      '隔离工作区未完整检出，请勿在该目录继续修改代码。Git 对象读取失败或缺失（fatal: unable to read sha1 file of <path>）；请检查仓库完整性或部分克隆远端连接后重试';
    const snapshot = {
      commit: 'a'.repeat(40),
      read: vi.fn(async () => ''),
      activate: vi.fn(async () => {
        throw new Error(activationError);
      }),
    };
    const query = { requested: false, snapshot };
    const initial = createFakeHandle('initial', () => {
      query.requested = true;
    });
    const resume = vi.fn(async () => createFakeHandle('resumed'));
    const reopen = vi.fn(async () => createFakeHandle('reopened'));
    const handle = withProjectCheckout(initial, query, resume, undefined, reopen);

    const events: AgentEvent[] = [];
    const consume = (async () => {
      for await (const event of handle.events()) events.push(event);
    })();

    try {
      await handle.send({ type: 'user', content: 'Edit project' });
      await vi.waitFor(() => {
        expect(events.some((event) => event.type === 'error')).toBe(true);
        expect(handle.isTurnRunning?.()).toBe(false);
      });

      const errorEvent = events.find((event) => event.type === 'error');
      expect(errorEvent).toMatchObject({
        type: 'error',
        data: {
          message: expect.stringContaining('Unable to continue in an isolated checkout.'),
        },
      });
      const message = (errorEvent?.data as { message: string }).message;
      expect(message).toContain('fatal: unable to read sha1 file');
      expect(message).toContain('隔离工作区未完整检出');
      expect(message).toContain('请勿在该目录继续修改代码');
      expect(resume).not.toHaveBeenCalled();
      expect((snapshot as { activated?: boolean }).activated).toBeUndefined();

      await handle.send({ type: 'user', content: 'Retry read only' });
      expect(reopen).toHaveBeenCalledOnce();
      expect(resume).not.toHaveBeenCalled();
    } finally {
      await handle.close();
      await consume;
    }
  });

  it.each(['codex', 'claude-code'] as const)('limits %s snapshot checkout guidance to user-requested external reads after project queries', async (agentKind) => {
    const snapshot = {
      commit: 'a'.repeat(40),
      read: vi.fn(async () => ''),
      activate: vi.fn(async () => {}),
    };
    const query = { requested: false, snapshot };
    const initial = createFakeHandle('initial', undefined, agentKind);
    const send = vi.spyOn(initial, 'send');
    const handle = withProjectCheckout(initial, query, vi.fn(async () => createFakeHandle('resumed', undefined, agentKind)));
    const events: AgentEvent[] = [];
    const consume = (async () => {
      for await (const event of handle.events()) events.push(event);
    })();

    try {
      await handle.send({ type: 'user', content: 'Read the public repository.' });
      const message = send.mock.calls[0]?.[0] as { content: string };
      expect(message.content).toContain('try project queries first');
      expect(message.content).toContain('For a user-requested external read, try project queries first. Only if they cannot perform that read,');
      expect(message.content).toContain('purpose external_read');
      expect(message.content).not.toContain('external read or tool call');
      expect(message.content).toContain('commands and network access still follow the current permissions');
    } finally {
      await handle.close();
      await consume;
    }
  });

  it('does not ask Pi snapshot sessions to pass an unsupported external_read purpose', async () => {
    const snapshot = {
      commit: 'a'.repeat(40),
      read: vi.fn(async () => ''),
      activate: vi.fn(async () => {}),
    };
    const query = { requested: false, snapshot };
    const initial = createFakeHandle('initial', undefined, 'pi');
    const send = vi.spyOn(initial, 'send');
    const handle = withProjectCheckout(initial, query, vi.fn(async () => createFakeHandle('resumed', undefined, 'pi')));
    const events: AgentEvent[] = [];
    const consume = (async () => {
      for await (const event of handle.events()) events.push(event);
    })();

    try {
      await handle.send({ type: 'user', content: 'Read the public repository.' });
      const message = send.mock.calls[0]?.[0] as { content: string };
      expect(message.content).toContain(
        'For edits, builds, local tests or explicitly requested desktop actions the snapshot cannot perform, call cindy_request_worktree.',
      );
      expect(message.content).not.toContain('external_read');
      expect(message.content).not.toContain('purpose external_read');
    } finally {
      await handle.close();
      await consume;
    }
  });
});

describe('withProjectCheckout project context', () => {
  it('states the base branch and subdirectory and resumes in the checked out subdirectory', async () => {
    const snapshot = {
      commit: 'b'.repeat(40),
      baseBranch: 'origin/main',
      subdir: 'group-a/project-a',
      checkoutWorkingDir: '/isolated/group-a/project-a',
      read: vi.fn(async () => ''),
      activate: vi.fn(async () => {}),
    };
    const query = { requested: false, snapshot };
    const initialMessages: string[] = [];
    const resumedMessages: string[] = [];
    const initial = createFakeHandle('initial', (message) => {
      initialMessages.push(String(message.content));
      query.requested = true;
    });
    const resumed = createFakeHandle('resumed', (message) => {
      resumedMessages.push(String(message.content));
    });
    const resume = vi.fn(async () => resumed);
    const handle = withProjectCheckout(initial, query, resume);
    const events: AgentEvent[] = [];
    const consume = (async () => {
      for await (const event of handle.events()) events.push(event);
    })();
    try {
      await handle.send({ type: 'user', content: 'Edit the project' });
      await vi.waitFor(() => expect(resumedMessages).toHaveLength(1));
      expect(initialMessages).toHaveLength(1);
      expect(initialMessages[0]).toContain('Git commit ' + snapshot.commit);
      expect(initialMessages[0]).toContain('base branch origin/main');
      expect(initialMessages[0]).toContain('repository subdirectory "group-a/project-a"');
      expect(initialMessages[0]).toContain('snapshot paths are relative to the repository root');
      expect(resume).toHaveBeenCalledOnce();
      expect(resume.mock.calls[0]).toMatchObject([initial, expect.any(AbortSignal), { workingDir: snapshot.checkoutWorkingDir }]);
      expect(resumedMessages[0]).toContain('is ready at the requested commit in repository subdirectory "group-a/project-a"');
      await handle.close();
      await consume;
    } finally {
      await handle.close();
      await consume;
    }
  });
});
