import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ORCA_COLLABORATION_SETTINGS,
  buildDraftWorkerInitialTask,
  createWorkerLabel,
  getActiveOrcaWorkersForLead,
  indexActiveOrcaWorkersByLead,
  normalizeOrcaDeviceId,
  normalizeOrcaWorkerLabel,
  normalizeOrcaWorkerRole,
  orcaDispatchToolFromCall,
  orcaLeadSessionKey,
  orcaWorkerSessionTitle,
  orcaWorkerSlotState,
  parseOrcaCollaborationSettings,
  parseOrcaTeamWorkers,
  readOrcaCollabPolicy,
  readOrcaTeamLeadSessionId,
  shouldShowWorkerLabel,
} from '../orcaTeam.js';

describe('orca team shared helpers', () => {
  it('derives unique slug labels from roles', () => {
    expect(createWorkerLabel('Developer', [])).toBe('developer');
    expect(createWorkerLabel('Code Reviewer!', [])).toBe('code-reviewer');
    expect(createWorkerLabel('developer', ['developer', 'Developer-2'])).toBe('developer-3');
    expect(createWorkerLabel('   ', [])).toBe('worker');
    expect(createWorkerLabel('--- lead ---', [])).toBe('lead');
    expect(createWorkerLabel(`${'-'.repeat(50_000)}x`, [])).toBe('x');
    expect(shouldShowWorkerLabel('developer', 'developer-2')).toBe(true);
    expect(shouldShowWorkerLabel('developer', 'developer')).toBe(false);
  });

  it('normalizes worker labels and roles with the shared create/rename contract', () => {
    expect(normalizeOrcaWorkerLabel('  Backend-2 ')).toEqual({ ok: true, value: 'backend-2' });
    expect(normalizeOrcaWorkerLabel('')).toEqual({ ok: false, message: 'label required' });
    expect(normalizeOrcaWorkerLabel('a'.repeat(33))).toEqual({
      ok: false,
      message: 'label must be 1-32 chars',
    });
    expect(normalizeOrcaWorkerLabel('前端')).toEqual({
      ok: false,
      message: 'label may only contain letters, numbers, hyphens and underscores',
    });
    expect(normalizeOrcaWorkerRole('  Reviewer ')).toEqual({ ok: true, value: 'Reviewer' });
    expect(normalizeOrcaWorkerRole('   ')).toEqual({ ok: false, message: 'role required' });
    expect(normalizeOrcaWorkerRole('r'.repeat(33))).toEqual({
      ok: false,
      message: 'role must be 1-32 chars',
    });
    expect(orcaWorkerSessionTitle('reviewer', 'reviewer-2')).toBe('Worker · reviewer · reviewer-2');
    expect(orcaWorkerSessionTitle('reader', 'reader')).toBe('Worker · reader');
    expect(orcaWorkerSessionTitle('reader', 'READER')).toBe('Worker · reader');
  });

  it('keeps pending Lead input as context only when a Worker task exists', () => {
    expect(buildDraftWorkerInitialTask(undefined, 'lead text')).toBeUndefined();
    expect(buildDraftWorkerInitialTask('  review  ', undefined)).toBe('review');
    expect(buildDraftWorkerInitialTask('review', 'lead text')).toContain('Pending Lead input:\n');
    expect(buildDraftWorkerInitialTask('review', 'lead text')?.endsWith('lead text')).toBe(true);
  });

  it('keeps the execution device of a worker running on another computer', () => {
    const [remote, partial] = parseOrcaTeamWorkers([
      {
        id: 'w-1',
        sessionId: 'proxy-1',
        role: 'reader',
        status: 'idle',
        session: { agentKind: 'codex' },
        executionDevice: {
          deviceId: 'mac-mini',
          remoteSessionId: 'remote-1',
          deviceName: 'Mac mini',
          reachable: false,
        },
      },
      { id: 'w-2', sessionId: 's-2', executionDevice: { deviceId: 'x' } },
    ]);
    expect(remote!.executionDevice).toEqual({
      deviceId: 'mac-mini',
      remoteSessionId: 'remote-1',
      deviceName: 'Mac mini',
      reachable: false,
    });
    expect(partial).not.toHaveProperty('executionDevice');
  });

  it('marks a plugin engine Worker by its engine, and only that kind', () => {
    const [engine, builtIn] = parseOrcaTeamWorkers([
      { id: 'w-1', sessionId: 's-1', session: { agentKind: 'acp', providerId: 'acp-plugin:dsh-acp:dsh', model: 'dsh-pro' } },
      { id: 'w-2', sessionId: 's-2', session: { agentKind: 'codex', providerId: 'openai' } },
    ]);
    expect(engine!.pluginEngineProviderId).toBe('acp-plugin:dsh-acp:dsh');
    expect(builtIn).not.toHaveProperty('pluginEngineProviderId');
  });

  it('takes the entire model identity from one snapshot while retaining Worker details', () => {
    const session = {
      title: 'Review', agentKind: 'acp', model: 'old', effort: 'high', providerId: 'old-engine',
      agentDeviceId: 'old-source', modelGroupRouteName: 'old-route',
    };
    const row = { id: 'w', sessionId: 's', role: 'reviewer', label: 'api', focused: true, status: 'running', session };
    const modelIdentity = {
      agentKind: 'acp', model: 'new', effort: 'low', providerId: 'current-engine',
      agentDeviceId: 'current-source', modelGroupRouteName: 'current-route',
    };
    const [plugin, builtIn] = parseOrcaTeamWorkers([
      { ...row, modelIdentity },
      { ...row, modelIdentity: { agentKind: 'pi', model: 'live', effort: null } },
    ]);
    const details = { workerId: 'w', sessionId: 's', role: 'reviewer', label: 'api', focused: true, status: 'running', title: 'Review' };
    expect(plugin).toEqual({ ...details, ...modelIdentity, pluginEngineProviderId: 'current-engine' });
    expect(builtIn).toEqual({ ...details, agentKind: 'pi', model: 'live', effort: null });
  });

  it.each([undefined, null, [], { model: 'partial' }, { agentKind: 'unknown', model: 'bad', effort: null }])(
    'uses the session when the runtime identity is missing or malformed (%j)', modelIdentity => {
      const session = { agentKind: 'codex', model: 'legacy', effort: 'high', providerId: 'openai', agentDeviceId: 'desk' };
      expect(parseOrcaTeamWorkers([{ id: 'w', sessionId: 's', session, modelIdentity }])[0]).toMatchObject(session);
    },
  );

  it('parses worker records defensively and drops rows without identity', () => {
    const workers = parseOrcaTeamWorkers([
      {
        id: 'w-1',
        sessionId: 's-1',
        role: 'reviewer',
        label: 'reviewer',
        status: 'running',
        focused: true,
        session: { agentKind: 'codex', model: 'gpt-5.5', effort: 'high', title: 'Review' },
      },
      { id: 'w-2', sessionId: 's-2', status: 'weird', session: null },
      { id: 'missing-session' },
      'garbage',
    ]);
    expect(workers).toEqual([
      {
        workerId: 'w-1',
        sessionId: 's-1',
        role: 'reviewer',
        label: 'reviewer',
        status: 'running',
        focused: true,
        agentKind: 'codex',
        model: 'gpt-5.5',
        effort: 'high',
        title: 'Review',
      },
      {
        workerId: 'w-2',
        sessionId: 's-2',
        role: 'developer',
        label: null,
        status: 'idle',
        focused: false,
        agentKind: 'claude-code',
        model: null,
        effort: null,
        title: null,
      },
    ]);
    expect(parseOrcaTeamWorkers(null)).toEqual([]);
  });

  it('parses collaboration settings defensively', () => {
    expect(parseOrcaCollaborationSettings({
      workerSoftLimit: 3,
      workerHardLimit: 6,
      workerIdleReleaseMinutes: 10,
      isCustomized: true,
    })).toEqual({ workerSoftLimit: 3, workerHardLimit: 6, workerIdleReleaseMinutes: 10 });
    expect(parseOrcaCollaborationSettings({ workerSoftLimit: 2 }).workerHardLimit).toBe(8);
    expect(parseOrcaCollaborationSettings('bad')).toEqual(DEFAULT_ORCA_COLLABORATION_SETTINGS);
    expect(DEFAULT_ORCA_COLLABORATION_SETTINGS.workerIdleReleaseMinutes).toBe(30);
    expect(parseOrcaCollaborationSettings({ workerSoftLimit: 2 }).workerIdleReleaseMinutes).toBe(30);
    expect(parseOrcaCollaborationSettings({ workerIdleReleaseMinutes: 0 }).workerIdleReleaseMinutes).toBe(0);
  });

  it('counts every non-archived Worker against the soft and hard limits', () => {
    const worker = parseOrcaTeamWorkers([{ id: 'w', sessionId: 's' }])[0]!;
    const limits = { workerSoftLimit: 2, workerHardLimit: 3 };
    expect(orcaWorkerSlotState([worker], limits)).toBe('ok');
    expect(orcaWorkerSlotState([worker, worker], limits)).toBe('soft');
    expect(orcaWorkerSlotState([worker, worker, worker], limits)).toBe('hard');
  });

  it('reads the collab policy and fails closed for dialogue on hosts that do not echo the kind', () => {
    expect(readOrcaCollabPolicy({ effectiveEnabled: true }, 'project')).toEqual({ enabled: true, unsupported: false });
    expect(readOrcaCollabPolicy({ effectiveEnabled: false }, 'project')).toEqual({ enabled: false, unsupported: false });
    expect(readOrcaCollabPolicy({ effectiveEnabled: true }, 'dialogue')).toEqual({ enabled: false, unsupported: true });
    expect(readOrcaCollabPolicy({ effectiveEnabled: true, collabWorkspaceKind: 'dialogue' }, 'dialogue'))
      .toEqual({ enabled: true, unsupported: false });
  });

  it('reads the Lead id from a team record', () => {
    expect(readOrcaTeamLeadSessionId({ leadSessionId: 'lead-1' })).toBe('lead-1');
    expect(readOrcaTeamLeadSessionId(null)).toBeNull();
  });

  it('indexes active local, remote and retained Orca workers per device-scoped lead and skips released or archived rows', () => {
    const index = indexActiveOrcaWorkersByLead(
      [
        { id: 'w-local', status: 'active', orcaRole: 'worker', orcaLeadSessionId: 'lead-1' },
        { id: 'w-archived', status: 'archived', orcaRole: 'worker', orcaLeadSessionId: 'lead-1' },
        { id: 'w-other-dev', status: 'active', deviceLinkDeviceId: 'dev-b', orcaRole: 'worker', orcaLeadSessionId: 'lead-1' },
        {
          id: 'w-remote-for-local',
          status: 'active',
          deviceLinkDeviceId: 'dev-b',
          orcaRemoteLead: { leadDeviceId: 'dev-self', leadSessionId: 'lead-1' },
        },
        {
          id: 'w-released',
          status: 'active',
          deviceLinkDeviceId: 'dev-b',
          orcaRemoteLead: { leadDeviceId: 'dev-self', leadSessionId: 'lead-1', releasedAt: 1700000000000 },
        },
      ],
      {
        selfDeviceId: 'dev-self',
        retainedProjections: [
          ['lead-1', null, [
            { sessionId: 'w-local', deviceId: null },
            { sessionId: 'w-retained', deviceId: 'dev-c' },
          ]],
        ],
      },
    );

    expect(normalizeOrcaDeviceId('dev-self', 'dev-self')).toBeNull();
    expect(orcaLeadSessionKey('lead-1', 'dev-self', 'dev-self')).toBe(orcaLeadSessionKey('lead-1', null, 'dev-self'));
    expect(getActiveOrcaWorkersForLead(index, { id: 'lead-1' }, 'dev-self')).toEqual([
      { sessionId: 'w-local', deviceId: null },
      { sessionId: 'w-remote-for-local', deviceId: 'dev-b' },
      { sessionId: 'w-retained', deviceId: 'dev-c' },
    ]);
    expect(getActiveOrcaWorkersForLead(index, { id: 'lead-1', deviceLinkDeviceId: 'dev-b' }, 'dev-self')).toEqual([
      { sessionId: 'w-other-dev', deviceId: 'dev-b' },
    ]);
  });

  it('unwraps only strict cindy_orca call_tool envelopes in orcaDispatchToolFromCall', () => {
    expect(orcaDispatchToolFromCall('mcp__cindy_orca__call_tool', {
      name: 'send_to_worker',
      args: { target_session_id: 'w-1', message: 'go' },
    })).toEqual({
      tool: 'send_to_worker',
      input: { target_session_id: 'w-1', message: 'go' },
    });
    expect(orcaDispatchToolFromCall('mcp:cindy_orca:call_tool', {
      name: 'create_workers',
      args: { workers: [] },
    })).toEqual({
      tool: 'create_workers',
      input: { workers: [] },
    });
    expect(orcaDispatchToolFromCall('mcp__cindy_orca__call_tool', {
      name: 'send_to_worker',
      args: { target_session_id: 'w-1' },
      extra: true,
    })).toBeUndefined();
    expect(orcaDispatchToolFromCall('mcp__cindy_orca__call_tool', {
      name: ' send_to_worker',
      args: {},
    })).toBeUndefined();
    expect(orcaDispatchToolFromCall('mcp__cindy_orca__call_tool', {
      name: 'create_workers',
      args: [],
    })).toBeUndefined();
  });
});
