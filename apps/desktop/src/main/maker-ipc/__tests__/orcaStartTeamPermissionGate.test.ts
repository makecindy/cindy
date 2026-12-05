import { describe, expect, it, vi } from 'vitest';

import { startOrcaTeamWithPermissionGate } from '../orcaStartTeamPermissionGate.js';

describe('startOrcaTeamWithPermissionGate', () => {
  it.each(['cancelled', 'timeout', 'session_closed', 'session_aborted'] as const)(
    'does not update preferences or create a Team when confirmation ends as %s',
    async (reason) => {
      const startTeam = vi.fn();

      const result = await startOrcaTeamWithPermissionGate(
        { leadSessionId: 'lead-1', workerPermissionMode: 'bypassPermissions' },
        {
          getCurrentWorkerPermissionMode: () => 'auto',
          requestFullAccessConfirmation: vi.fn().mockResolvedValue({
            confirmed: false,
            reason,
          }),
          startTeam,
        },
      );

      expect(result).toMatchObject({
        ok: false,
        errorCode: reason === 'timeout' ? 'CONFIRM_TIMEOUT' : 'USER_CANCELLED',
      });
      expect(startTeam).not.toHaveBeenCalled();
    },
  );

  it('calls lifecycle only after the user confirms Full access', async () => {
    const startTeam = vi.fn().mockResolvedValue({ ok: true, teamId: 'team-1' });
    const requestFullAccessConfirmation = vi.fn().mockResolvedValue({ confirmed: true });

    const result = await startOrcaTeamWithPermissionGate(
      { leadSessionId: 'lead-1', workerPermissionMode: 'bypassPermissions' },
      {
        getCurrentWorkerPermissionMode: () => 'auto',
        requestFullAccessConfirmation,
        startTeam,
      },
    );

    expect(requestFullAccessConfirmation).toHaveBeenCalledWith('lead-1');
    expect(startTeam).toHaveBeenCalledWith({
      leadSessionId: 'lead-1',
      workerPermissionMode: 'bypassPermissions',
    });
    expect(result).toEqual({ ok: true, teamId: 'team-1' });
  });

  it.each([
    ['auto', 'auto'],
    ['auto', undefined],
    ['bypassPermissions', 'bypassPermissions'],
  ] as const)('does not prompt when current=%s and requested=%s', async (current, requested) => {
    const requestFullAccessConfirmation = vi.fn();
    const startTeam = vi.fn().mockResolvedValue({ ok: true, teamId: 'team-1' });

    await startOrcaTeamWithPermissionGate(
      { leadSessionId: 'lead-1', workerPermissionMode: requested },
      {
        getCurrentWorkerPermissionMode: () => current,
        requestFullAccessConfirmation,
        startTeam,
      },
    );

    expect(requestFullAccessConfirmation).not.toHaveBeenCalled();
    expect(startTeam).toHaveBeenCalledTimes(1);
  });

  // 生产入口：startOrcaTeamWithPermissionGate；依据：完全访问 Lead 下开协同默认完全访问；
  // 缺口：此前用例未传入 Lead 权限档；最小失败输入：全局 auto + 完全访问 Lead 显式传 bypassPermissions（unit）。
  it('admits a Full access Lead without confirmation while keeping global Auto preference intact', async () => {
    const requestFullAccessConfirmation = vi.fn();
    const startTeam = vi.fn().mockResolvedValue({ ok: true, teamId: 'team-1' });

    const result = await startOrcaTeamWithPermissionGate(
      { leadSessionId: 'lead-full', workerPermissionMode: 'bypassPermissions' },
      {
        getCurrentWorkerPermissionMode: () => 'auto',
        getLeadPermissionMode: async () => 'bypassPermissions',
        requestFullAccessConfirmation,
        startTeam,
      },
    );

    expect(requestFullAccessConfirmation).not.toHaveBeenCalled();
    expect(startTeam).toHaveBeenCalledWith({
      leadSessionId: 'lead-full',
      workerPermissionMode: 'bypassPermissions',
      persistWorkerPermissionMode: false,
    });
    expect(result).toEqual({ ok: true, teamId: 'team-1' });
  });

  it.each(['ask', 'auto', 'acceptEdits'] as const)(
    'still requires confirmation when Lead permission is %s and global preference is auto',
    async (leadMode) => {
      const requestFullAccessConfirmation = vi.fn().mockResolvedValue({ confirmed: false, reason: 'cancelled' });
      const startTeam = vi.fn();

      const result = await startOrcaTeamWithPermissionGate(
        { leadSessionId: 'lead-1', workerPermissionMode: 'bypassPermissions' },
        {
          getCurrentWorkerPermissionMode: () => 'auto',
          getLeadPermissionMode: async () => leadMode,
          requestFullAccessConfirmation,
          startTeam,
        },
      );

      expect(requestFullAccessConfirmation).toHaveBeenCalledWith('lead-1');
      expect(startTeam).not.toHaveBeenCalled();
      expect(result).toMatchObject({ ok: false, errorCode: 'USER_CANCELLED' });
    },
  );
});
