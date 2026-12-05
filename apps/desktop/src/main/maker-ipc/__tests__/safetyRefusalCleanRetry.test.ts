import { describe, expect, it, vi } from 'vitest';
import type { HandoffSourceMessage } from '../agentHandoff.js';
import {
  planCleanSafetyRefusalHistory,
  prepareCleanSafetyRefusalRetryWithPorts,
  type CleanSafetyRefusalRetryPorts,
  type SafetyRefusalCleanRebuildAgentKind,
} from '../safetyRefusalCleanRetry.js';

function msg(
  role: string,
  content: unknown,
  extras: Partial<HandoffSourceMessage> = {},
): HandoffSourceMessage {
  return {
    role,
    content,
    createdAt: 1000,
    ...extras,
  };
}

describe('safetyRefusalCleanRetry', () => {
  describe('planCleanSafetyRefusalHistory', () => {
    it('excludes the refused first turn (including leaked tool markup & unexecuted tool_use) and requests replay-original', () => {
      const history: HandoffSourceMessage[] = [
        msg('user', 'Check the dashboard logs', { clientId: 'u-1', createdAt: 1 }),
        msg('assistant', '<invoke name="ToolSearch"></invoke><thinking_mode>high</thinking_mode>', { createdAt: 2 }),
        msg('tool_use', { name: 'ToolSearch', input: { query: 'logs' } }, { createdAt: 3 }),
        msg('error', "API Error: Opus 5.5's safeguards flagged this message. Details: [reasoning_extraction]", { createdAt: 4 }),
      ];

      const plan = planCleanSafetyRefusalHistory(history, 'u-1');
      expect(plan.mode).toBe('replay-original');
      expect(plan.cleanHistory).toEqual([]);
    });

    it('keeps prior completed turns and excludes only the refused turn when zero side effects completed in that turn', () => {
      const history: HandoffSourceMessage[] = [
        msg('user', 'Turn 1 prompt', { clientId: 'u-1', createdAt: 1 }),
        msg('assistant', 'Turn 1 answer', { createdAt: 2 }),
        msg('error', 'Old non-fatal error', { createdAt: 3 }),
        msg('user', 'Turn 2 prompt', { clientId: 'u-2', createdAt: 4 }),
        msg('assistant', 'Partial leaked text before safety block', { createdAt: 5 }),
        msg('error', 'Output blocked by content filtering policy', { createdAt: 6 }),
      ];

      const plan = planCleanSafetyRefusalHistory(history, 'u-2');
      expect(plan.mode).toBe('replay-original');
      expect(plan.cleanHistory.map((m) => [m.role, m.content])).toEqual([
        ['user', 'Turn 1 prompt'],
        ['assistant', 'Turn 1 answer'],
      ]);
    });

    it('preserves completed tool_result / ask_user / plan_review side effects and switches to continue mode', () => {
      const history: HandoffSourceMessage[] = [
        msg('user', 'Edit config and run tests', { clientId: 'u-1', createdAt: 1 }),
        msg('tool_use', { name: 'Write', input: { path: 'a.ts' } }, { createdAt: 2 }),
        msg('tool_result', { content: 'wrote a.ts' }, { createdAt: 3 }),
        msg('assistant', 'Corrupted trailing fragment before refusal', { createdAt: 4 }),
        msg('error', 'safety refusal', { createdAt: 5 }),
      ];

      const plan = planCleanSafetyRefusalHistory(history, 'u-1');
      expect(plan.mode).toBe('continue');
      expect(plan.cleanHistory.map((m) => m.role)).toEqual(['user', 'tool_use', 'tool_result']);
    });

    it('strips trailing refused assistant/unexecuted tool_use fragments even when sourceUserClientId is missing or outside the window', () => {
      const history: HandoffSourceMessage[] = [
        msg('user', 'Deploy build', { clientId: 'u-1', createdAt: 1 }),
        msg('tool_use', { name: 'Bash', input: { command: 'deploy' } }, { createdAt: 2 }),
        msg('tool_result', { content: 'deployed' }, { createdAt: 3 }),
        msg('assistant', '<invoke name="ToolSearch"></invoke> leaked fragment', { createdAt: 4 }),
        msg('tool_use', { name: 'ToolSearch', input: {} }, { createdAt: 5 }),
        msg('error', 'safety refusal', { createdAt: 6 }),
      ];

      expect(planCleanSafetyRefusalHistory([], '').mode).toBe('replay-original');
      const missingAnchor = planCleanSafetyRefusalHistory(history, '');
      expect(missingAnchor.mode).toBe('continue');
      expect(missingAnchor.cleanHistory.map((m) => m.role)).toEqual(['user', 'tool_use', 'tool_result']);

      const outsideWindow = planCleanSafetyRefusalHistory(history, 'u-older-than-2000');
      expect(outsideWindow.mode).toBe('continue');
      expect(outsideWindow.cleanHistory.map((m) => m.role)).toEqual(['user', 'tool_use', 'tool_result']);

      // Even when no user message remains in the 2000-message window, keep through the last completed side effect.
      const noUserWindow: HandoffSourceMessage[] = [
        msg('tool_use', { name: 'Bash', input: { command: 'step-99' } }, { createdAt: 10 }),
        msg('tool_result', { content: 'done' }, { createdAt: 11 }),
        msg('assistant', 'corrupted fragment before block', { createdAt: 12 }),
        msg('tool_use', { name: 'Read', input: { path: 'x' } }, { createdAt: 13 }),
        msg('error', 'safety refusal', { createdAt: 14 }),
      ];
      const noUserPlan = planCleanSafetyRefusalHistory(noUserWindow, 'u-scrolled-out');
      expect(noUserPlan.mode).toBe('continue');
      expect(noUserPlan.cleanHistory.map((m) => m.role)).toEqual(['tool_use', 'tool_result']);
    });

    it('drops the refused output when the window has no user message or completed side effect', () => {
      const unanchored: HandoffSourceMessage[] = [
        msg('assistant', '<invoke name="ToolSearch"></invoke> leaked fragment', { createdAt: 1 }),
        msg('tool_use', { name: 'ToolSearch', input: {} }, { createdAt: 2 }),
        msg('error', 'safety refusal', { createdAt: 3 }),
      ];
      const plan = planCleanSafetyRefusalHistory(unanchored, 'u-scrolled-out');
      expect(plan.mode).toBe('continue');
      expect(plan.cleanHistory).toEqual([]);
    });

    it('trims trailing refused assistant/unexecuted tool_use fragments when preserveLatestUserOnFallback is set', () => {
      const history: HandoffSourceMessage[] = [
        msg('user', 'Earlier turn', { clientId: 'u-1', createdAt: 1 }),
        msg('assistant', 'Earlier reply', { createdAt: 2 }),
        msg('user', 'Refused turn', { clientId: 'u-2', createdAt: 3 }),
        msg('tool_use', { name: 'Write', input: { path: 'a.ts' } }, { createdAt: 4 }),
        msg('tool_result', { content: 'ok' }, { createdAt: 5 }),
        msg('assistant', '<invoke name="ToolSearch"></invoke>', { createdAt: 6 }),
        msg('tool_use', { name: 'ToolSearch', input: {} }, { createdAt: 7 }),
        msg('error', 'safety refusal', { createdAt: 8 }),
      ];

      const plan = planCleanSafetyRefusalHistory(history, undefined, { preserveLatestUserOnFallback: true });
      expect(plan.mode).toBe('continue');
      expect(plan.cleanHistory.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'tool_use', 'tool_result']);
    });
  });

  describe('prepareCleanSafetyRefusalRetryWithPorts', () => {
    it.each(['cc', 'codex', 'pi', 'acp'] as SafetyRefusalCleanRebuildAgentKind[])(
      'rebuilds a clean native session for %s, clears sdkSessionId, and clears handoff on empty turn-1 history',
      async (agentKind) => {
        const liveSession = { id: 's-1' };
        const leases = new WeakMap<object, number>();
        const events: string[] = [];
        const ports: CleanSafetyRefusalRetryPorts<typeof liveSession> = {
          withSendToSessionLock: async (_id, fn) => fn(),
          getLiveSession: () => liveSession,
          closeSession: vi.fn(async () => {
            expect(leases.get(liveSession)).toBe(7);
            events.push('close');
          }),
          pendingSessionRuntimeFallbackRebuilds: {
            set: (session, token) => leases.set(session, token),
            delete: (session) => leases.delete(session),
          },
          drainPersistQueue: vi.fn(async () => {
            events.push('drain');
          }),
          readSessionRow: vi.fn(async () => ({
            status: 'active',
            agentKind,
            model: 'claude-opus-5-5',
            providerId: 'anthropic',
            clearedAt: null,
          })),
          listMessagesForAgentHandoff: vi.fn(async () => [
            msg('user', 'Hello', { clientId: 'u-1', createdAt: 1 }),
            msg('assistant', '<invoke name="ToolSearch"></invoke>', { createdAt: 2 }),
          ]),
          resolveHandoffWindow: vi.fn(async () => 200_000),
          readHandoffGeneration: () => 3,
          setPendingHandoff: vi.fn(),
          clearPendingHandoff: vi.fn(),
          commitContextRebuild: vi.fn(async () => {
            events.push('commit');
          }),
          broadcastSessionPatched: vi.fn(),
        };

        const result = await prepareCleanSafetyRefusalRetryWithPorts(ports, 's-1', {
          sourceUserClientId: 'u-1',
          attemptToken: 7,
          isCurrent: () => true,
          drainPersistQueue: async () => {
            events.push('request-drain');
          },
        });

        expect(result).toEqual({ mode: 'replay-original', rebuilt: true });
        expect(events).toEqual(['close', 'drain', 'request-drain', 'commit']);
        expect(leases.has(liveSession)).toBe(false);
        expect(ports.commitContextRebuild).toHaveBeenCalledWith(
          's-1',
          '',
          expect.objectContaining({
            reason: 'native-session-recovery',
            sourceUserClientId: 'u-1',
            sourceAgentKind: agentKind,
          }),
        );
        expect(ports.clearPendingHandoff).toHaveBeenCalledWith('s-1');
        expect(ports.setPendingHandoff).not.toHaveBeenCalled();
        expect(ports.broadcastSessionPatched).toHaveBeenCalledWith('s-1', {
          sdkSessionId: null,
          contextTokens: 0,
        });
      },
    );

    it('writes a non-empty clean handoff and sets pending handoff when prior turns or completed tool results exist', async () => {
      const liveSession = { id: 's-2' };
      const ports: CleanSafetyRefusalRetryPorts<typeof liveSession> = {
        withSendToSessionLock: async (_id, fn) => fn(),
        getLiveSession: () => liveSession,
        closeSession: vi.fn(async () => {}),
        pendingSessionRuntimeFallbackRebuilds: { set: vi.fn(), delete: vi.fn() },
        readSessionRow: vi.fn(async () => ({
          status: 'active',
          agentKind: 'codex' as const,
          model: 'gpt-5.4',
          providerId: 'openai',
          clearedAt: 500,
        })),
        listMessagesForAgentHandoff: vi.fn(async () => [
          msg('user', 'Run migration', { clientId: 'u-2', createdAt: 1000 }),
          msg('tool_use', { name: 'Bash', input: { command: 'echo ok' } }, { createdAt: 1001 }),
          msg('tool_result', { content: 'ok' }, { createdAt: 1002 }),
          msg('assistant', 'Refused partial text', { createdAt: 1003 }),
        ]),
        resolveHandoffWindow: vi.fn(async () => 128_000),
        readHandoffGeneration: () => 9,
        setPendingHandoff: vi.fn(),
        clearPendingHandoff: vi.fn(),
        commitContextRebuild: vi.fn(async () => {}),
        broadcastSessionPatched: vi.fn(),
      };

      const result = await prepareCleanSafetyRefusalRetryWithPorts(ports, 's-2', {
        sourceUserClientId: 'u-2',
        attemptToken: 11,
        isCurrent: () => true,
      });

      expect(result).toEqual({ mode: 'continue', rebuilt: true });
      expect(ports.setPendingHandoff).toHaveBeenCalledWith('s-2', expect.stringContaining('Run migration'), 9);
      const handoffArg = (ports.setPendingHandoff as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string;
      expect(handoffArg).not.toContain('Refused partial text');
      expect(ports.clearPendingHandoff).not.toHaveBeenCalled();
    });
  });
});
