/**
 * Test value: the phone's production Device Link adapter must address the data owner,
 * use the existing control envelope once per tap, and never infer stop from a failed receipt.
 * The message card had no control entry before this change; pure renderer tests cannot
 * verify wire routing. Minimal failure: a Pi child on another device; unit tier here,
 * plus the loopback dispatcher test for the transport and Host handler.
 */
import { describe, expect, it, vi } from 'vitest';
import type { SubagentRunDetail } from '@cindy/maker-shared/subagent-workspace';
import {
  controlPiSubagent, piSubagentAvailableActions, readSubagentDetail,
  type PiSubagentInvoke,
} from '@/device-link/piSubagentControl';

const target = { provider: 'pi' as const, deviceId: 'desktop-device', sessionId: 'pi-parent', runIdOrAlias: 'spawn-tool' };
const detail = {
  id: 'durable-run', provider: 'pi', parentSessionId: 'pi-parent', logicalAgentId: 'runner',
  parentToolUseId: 'spawn-tool', status: 'running', children: [
    { id: 'child-one', role: 'research', status: 'running', resultReady: false },
  ],
  capabilities: { viewActivity: true, viewReturnedResult: true, viewFullTranscript: true,
    resume: true, steer: true, stop: true, parentContext: 'live' },
} as SubagentRunDetail;

describe('mobile Pi Subagent production Device Link adapter', () => {
  it('reads the authoritative Pi run under the chosen task and device', async () => {
    const invoke = vi.fn(async () => ({ supported: true, run: detail })) as unknown as PiSubagentInvoke;
    expect(await readSubagentDetail(invoke, target, () => undefined)).toBe(detail);
    expect(invoke).toHaveBeenCalledWith('desktop-device', 'local-db:subagent-runs:detail',
      [{ sessionId: 'pi-parent', provider: 'pi', runIdOrAlias: 'spawn-tool' }],
      { preSend: expect.any(Function), noResultCache: true });
  });

  it('does not attach an unrelated detail to the current task', async () => {
    const invoke = vi.fn(async () => ({ supported: true, run: { ...detail, parentSessionId: 'other-task' } })) as unknown as PiSubagentInvoke;
    expect(await readSubagentDetail(invoke, target, () => undefined)).toBeNull();
  });

  it.each(['steer', 'follow_up', 'resume', 'stop'] as const)(
    'sends %s once with the precise child and existing channel', async action => {
      const invoke = vi.fn(async () => ({ ok: true, controlled: 1 })) as unknown as PiSubagentInvoke;
      const message = action === 'stop' ? undefined : 'Please continue';
      expect(await controlPiSubagent(invoke, target, detail, action, message, 'child-one', () => undefined)).toBe(true);
      expect(invoke).toHaveBeenCalledOnce();
      expect(invoke).toHaveBeenCalledWith('desktop-device', 'maker:pi-subagent:control',
        [{ sessionId: 'pi-parent', taskId: 'spawn-tool', action,
          ...(message ? { message } : {}), childId: 'child-one' }],
        { preSend: expect.any(Function), noResultCache: true });
    },
  );

  it('keeps a failed stop as failure, never a synthetic stopped state', async () => {
    const invoke = vi.fn(async () => ({ ok: false, controlled: 0 })) as unknown as PiSubagentInvoke;
    expect(await controlPiSubagent(invoke, target, detail, 'stop', undefined, undefined, () => undefined)).toBe(false);
    expect(detail.status).toBe('running');
    expect(invoke).toHaveBeenCalledOnce();
  });

  it('offers resume only for terminal Pi parents and steers only before a child result', () => {
    expect(piSubagentAvailableActions(detail, detail.children?.[0], true))
      .toEqual({ followUp: true, steer: true, resume: false, stop: true });
    expect(piSubagentAvailableActions(detail, { ...detail.children![0], resultReady: true }, true).steer).toBe(false);
    const terminal = { ...detail, status: 'completed' as const };
    expect(piSubagentAvailableActions(terminal, detail.children?.[0], true).resume).toBe(true);
    expect(piSubagentAvailableActions(terminal, detail.children?.[0], false).resume).toBe(false);
    expect(piSubagentAvailableActions(detail, { ...detail.children![0], status: 'completed' }, true).stop).toBe(false);
  });
});
