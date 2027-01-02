import { beforeAll, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import {
  archiveOrcaWorker,
  buildOrcaEnableOptions,
  buildOrcaWorkerUpdatePatch,
  convergeOrcaWorkerModel,
  createOrcaWorker,
  describeOrcaError,
  dispatchOrcaWorkerTask,
  enableOrcaTeam,
  idleOrcaWorker,
  isOrcaCollabEligible,
  isOrcaDispatchOutcomeUnconfirmed,
  orcaWorkerFormFromPrefs,
  readOrcaCollabEntryStatus,
  rememberOrcaStartFailure,
  resolveOrcaDispatchSnapshotBeforeMs,
  narrowOrcaWorkerProvider,
  orcaWorkerProvidersForLead,
  parseOrcaExecutionDevices,
  isAbsoluteOrcaWorkerDir,
  subscribeOrcaStartFailure,
  summarizeOrcaTeamBar,
  takeOrcaStartFailure,
  updateOrcaWorker,
} from '@/session/orcaTeam';
import { DeviceLinkError, type DeviceLinkErrorCode } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers/registry';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { isAutoRecoveringRemoteError } from '@/device-link/remoteStatus';
import { defaultOrcaWorkerCreationPrefs } from '@/session/orcaWorkerPrefs';

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

type OrcaFake = Partial<MobileMakerTransport['orca']>;

function fakeMaker(opts: {
  capabilities?: unknown;
  capabilitiesError?: Error;
  orca?: OrcaFake;
}): MobileMakerTransport {
  return {
    listAvailableAgents: vi.fn(async () => ['codex']),
    getCapabilities: vi.fn(async () => {
      if (opts.capabilitiesError) throw opts.capabilitiesError;
      return opts.capabilities ?? { supportsOrcaWorkerPermissionMode: true };
    }),
    orca: {
      getCollabPolicy: vi.fn(async () => ({ effectiveEnabled: true })),
      enable: vi.fn(async () => ({ workerSessionId: 'worker-1' })),
      disable: vi.fn(async () => ({ ok: true })),
      createWorker: vi.fn(async () => ({ ok: true, workerSessionId: 'worker-2' })),
      dispatchUiAssignment: vi.fn(async () => ({ ok: true })),
      listWorkers: vi.fn(async () => []),
      getTeamByWorkerSession: vi.fn(async () => null),
      switchFocus: vi.fn(async () => ({ ok: true })),
      idleWorker: vi.fn(async () => ({ ok: true })),
      acknowledgeDone: vi.fn(async () => ({ ok: true })),
      archiveWorker: vi.fn(async () => ({ ok: true })),
      updateWorker: vi.fn(async () => ({ ok: true })),
      getCollaborationSettings: vi.fn(async () => ({})),
      ...opts.orca,
    },
  } as unknown as MobileMakerTransport;
}

const project = { orcaRole: null, workspaceKind: 'project' as const, workingDir: '/repo', remoteHostId: null };
const remoteLead = {
  leadDeviceId: 'lead-device', leadDeviceName: 'Lead computer', leadSessionId: 'lead-1',
  leadTitle: 'Lead task', workerLabel: 'tester',
};

describe('mobile Orca collaboration entry', () => {
  it('only offers collaboration to Lead-capable tasks', () => {
    expect(isOrcaCollabEligible(project)).toBe(true);
    expect(isOrcaCollabEligible({ ...project, workingDir: '' })).toBe(false);
    expect(isOrcaCollabEligible({ ...project, workspaceKind: 'dialogue', workingDir: null })).toBe(true);
    expect(isOrcaCollabEligible({ ...project, orcaRole: 'worker' })).toBe(false);
    expect(isOrcaCollabEligible(null)).toBe(false);
  });

  it('fails closed when the computer does not declare Worker permission support', async () => {
    const maker = fakeMaker({ capabilities: {} });
    await expect(readOrcaCollabEntryStatus(maker, project, 'codex')).resolves.toBe('unsupported');
    expect(maker.orca.getCollabPolicy).not.toHaveBeenCalled();
  });

  it('maps policy query results to entry states', async () => {
    await expect(readOrcaCollabEntryStatus(fakeMaker({}), project, 'codex')).resolves.toBe('ready');
    await expect(readOrcaCollabEntryStatus(fakeMaker({
      orca: { getCollabPolicy: vi.fn(async () => ({ effectiveEnabled: false })) },
    }), project, 'codex')).resolves.toBe('disabled');
    await expect(readOrcaCollabEntryStatus(fakeMaker({
      orca: { getCollabPolicy: vi.fn(async () => { throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] no'); }) },
    }), project, 'codex')).resolves.toBe('unsupported');
    await expect(readOrcaCollabEntryStatus(fakeMaker({
      orca: { getCollabPolicy: vi.fn(async () => { throw new Error('[NOT_CONNECTED] offline'); }) },
    }), project, 'codex')).resolves.toBe('unavailable');
  });

  it('skips the project policy query for SSH-remote sessions and existing Leads', async () => {
    const remote = fakeMaker({});
    await readOrcaCollabEntryStatus(remote, { ...project, remoteHostId: 'host-1' }, 'claude-code');
    expect(remote.orca.getCollabPolicy).toHaveBeenCalledWith(undefined, 'project');

    const lead = fakeMaker({});
    await expect(readOrcaCollabEntryStatus(lead, { ...project, orcaRole: 'lead' }, 'claude-code')).resolves.toBe('ready');
    expect(lead.orca.getCollabPolicy).not.toHaveBeenCalled();
  });
});

describe('mobile Orca collaboration mutations', () => {
  it('settles a timed-out Worker archive by rechecking the team once', async () => {
    const timeout = new Error('[INVOKE_TIMEOUT] timed out');
    const gone = fakeMaker({ orca: { archiveWorker: vi.fn(async () => { throw timeout; }), listWorkers: vi.fn(async () => []) } });
    await expect(archiveOrcaWorker(gone, 'lead-1', 'w-1')).resolves.toBeUndefined();
    const stillListed = fakeMaker({ orca: {
      archiveWorker: vi.fn(async () => { throw timeout; }),
      listWorkers: vi.fn(async () => [{ id: 'w-1', sessionId: 's-1' }]),
    } });
    await expect(archiveOrcaWorker(stillListed, 'lead-1', 'w-1')).rejects.toThrow('ORCA_ACTION_UNCONFIRMED');
    const recheckFailed = fakeMaker({ orca: {
      archiveWorker: vi.fn(async () => { throw timeout; }),
      listWorkers: vi.fn(async () => { throw new Error('[NOT_CONNECTED] offline'); }),
    } });
    await expect(archiveOrcaWorker(recheckFailed, 'lead-1', 'w-1')).rejects.toThrow('ORCA_ACTION_UNCONFIRMED');
    const listWorkers = vi.fn(async () => []);
    const rejected = fakeMaker({ orca: { archiveWorker: vi.fn(async () => { throw new Error('[WORKER_NOT_FOUND] x'); }), listWorkers } });
    await expect(archiveOrcaWorker(rejected, 'lead-1', 'w-1')).rejects.toThrow('WORKER_NOT_FOUND');
    expect(listWorkers).not.toHaveBeenCalled();
  });

  const form = {
    ...orcaWorkerFormFromPrefs({ ...defaultOrcaWorkerCreationPrefs(), workerPermissionMode: 'auto' }, 'codex'),
    model: null,
    role: 'Reviewer',
    initialTask: 'check tests',
  };

  it('preserves the remote device for first and added Workers and sends a folder only in path mode', async () => {
    const remote = { ...form, executionDeviceId: 'device-b', remoteDirMode: 'dialogue' as const, remoteDir: '/stale' };
    expect(buildOrcaEnableOptions(remote)).toMatchObject({ executionDeviceId: 'device-b' });
    expect(buildOrcaEnableOptions(remote)).not.toHaveProperty('workingDir');
    const maker = fakeMaker({});
    await createOrcaWorker(maker, 'lead-1', remote, []);
    expect(maker.orca.createWorker).toHaveBeenCalledWith(expect.objectContaining({ executionDeviceId: 'device-b' }));
    expect(vi.mocked(maker.orca.createWorker).mock.calls[0]![0]).not.toHaveProperty('workingDir');
    const path = { ...remote, remoteDirMode: 'path' as const, remoteDir: '  D:\\projects\\worker  ' };
    expect(buildOrcaEnableOptions(path)).toMatchObject({ executionDeviceId: 'device-b', workingDir: 'D:\\projects\\worker' });
    await createOrcaWorker(maker, 'lead-1', path, []);
    expect(maker.orca.createWorker).toHaveBeenLastCalledWith(expect.objectContaining({ workingDir: 'D:\\projects\\worker' }));
    for (const remoteDir of ['', 'relative/path', 'C:relative']) {
      expect(() => buildOrcaEnableOptions({ ...path, remoteDir })).toThrow('INVALID_PARAMS');
      await expect(createOrcaWorker(maker, 'lead-1', { ...path, remoteDir }, [])).rejects.toThrow('INVALID_PARAMS');
    }
    expect(maker.orca.createWorker).toHaveBeenCalledTimes(2);
  });

  it.each(['project', 'dialogue'] as const)('hides collaboration for a real remote Worker in a %s workspace', async (workspaceKind) => {
    const maker = fakeMaker({});
    const session = { ...project, workspaceKind, orcaRemoteLead: remoteLead };
    expect(isOrcaCollabEligible(session)).toBe(false);
    await expect(readOrcaCollabEntryStatus(maker, session, 'codex')).resolves.toBe('ineligible');
    expect(maker.getCapabilities).not.toHaveBeenCalled();
    expect(maker.orca.getCollabPolicy).not.toHaveBeenCalled();
    expect(isOrcaCollabEligible({ ...session, orcaRemoteLead: { ...remoteLead, releasedAt: 1 } })).toBe(false);
    expect(isOrcaCollabEligible({ ...session, orcaRole: 'lead' })).toBe(false);
    expect(isOrcaCollabEligible({ ...session, orcaRemoteLead: null })).toBe(true);
  });

  it('parses device versions conservatively and recognizes cross-platform absolute folders', () => {
    expect(parseOrcaExecutionDevices({ devices: [null, {}, { deviceId: 'b', name: 'B', supported: true }, { deviceId: 'old', supported: 1 }] }))
      .toEqual([{ deviceId: 'b', name: 'B', platform: null, supported: true }, { deviceId: 'old', name: 'old', platform: null, supported: false }]);
    expect(parseOrcaExecutionDevices(null)).toEqual([]);
    expect(parseOrcaExecutionDevices({ devices: 'bad' })).toEqual([]);
    for (const path of ['/srv/worker', 'C:\\work', 'C:/work', '\\\\server\\share']) expect(isAbsoluteOrcaWorkerDir(path)).toBe(true);
  });

  it('checks the Lead host through its registered Agent when the remote Worker uses Pi', async () => {
    const maker = fakeMaker({});
    vi.mocked(maker.getCapabilities).mockImplementation(async (agent) => {
      if (agent !== 'codex') throw new Error(`Agent '${agent}' is not registered`);
      return { supportsOrcaWorkerPermissionMode: true };
    });
    const remote = { ...form, agent: 'pi' as const, executionDeviceId: 'device-b' };
    await expect(enableOrcaTeam(maker, 'lead-1', buildOrcaEnableOptions(remote)))
      .resolves.toEqual({ workerSessionId: 'worker-1' });
    await expect(createOrcaWorker(maker, 'lead-1', remote, []))
      .resolves.toEqual({ workerSessionId: 'worker-2' });
    expect(maker.getCapabilities).toHaveBeenCalledTimes(2);
    expect(maker.getCapabilities).toHaveBeenCalledWith('codex');
    expect(maker.getCapabilities).not.toHaveBeenCalledWith('pi');
    expect(maker.orca.enable).toHaveBeenCalledWith('lead-1', expect.objectContaining({ workerAgent: 'pi', executionDeviceId: 'device-b' }));
    expect(maker.orca.createWorker).toHaveBeenCalledWith(expect.objectContaining({ agent: 'pi', executionDeviceId: 'device-b' }));
  });

  it('still refuses remote creation when the Lead host has no Agent or no permission support', async () => {
    const remote = { ...form, agent: 'pi' as const, executionDeviceId: 'device-b' };
    const empty = fakeMaker({});
    vi.mocked(empty.listAvailableAgents).mockResolvedValue([]);
    for (const maker of [empty, fakeMaker({ capabilities: {} })]) {
      await expect(enableOrcaTeam(maker, 'lead-1', buildOrcaEnableOptions(remote))).rejects.toThrow('CHANNEL_NOT_ALLOWED');
      await expect(createOrcaWorker(maker, 'lead-1', remote, [])).rejects.toThrow('CHANNEL_NOT_ALLOWED');
      expect(maker.orca.enable).not.toHaveBeenCalled();
      expect(maker.orca.createWorker).not.toHaveBeenCalled();
    }
  });

  it('sends the Worker Agent location only to a host that declares support', async () => {
    const elsewhere = {
      ...form,
      agent: 'pi' as const,
      agentDeviceId: 'share:s1',
      model: { id: 'spark/qwen', providerId: 'spark', effort: 'high', fast: false },
    };
    const supported = fakeMaker({ capabilities: { supportsOrcaWorkerPermissionMode: true, supportsOrcaWorkerAgentDevice: true } });
    await createOrcaWorker(supported, 'lead-1', elsewhere, []);
    expect(supported.orca.createWorker).toHaveBeenCalledWith(expect.objectContaining({
      agent: 'pi', agentDeviceId: 'share:s1', model: 'spark/qwen', providerId: 'spark',
    }));
    expect(supported.getCapabilities).toHaveBeenCalledWith('codex');
    expect(buildOrcaEnableOptions({ ...form, agentDeviceId: null })).toMatchObject({ agentDeviceId: null });
    expect(buildOrcaEnableOptions(form)).not.toHaveProperty('agentDeviceId');

    const legacy = fakeMaker({});
    await expect(createOrcaWorker(legacy, 'lead-1', elsewhere, [])).rejects.toThrow('CHANNEL_NOT_ALLOWED');
    await expect(enableOrcaTeam(legacy, 'lead-1', buildOrcaEnableOptions(elsewhere))).rejects.toThrow('CHANNEL_NOT_ALLOWED');
    expect(legacy.orca.createWorker).not.toHaveBeenCalled();
    expect(legacy.orca.enable).not.toHaveBeenCalled();
  });

  it("keeps another computer's source when narrowing against the controlled computer's catalog", () => {
    const elsewhere = { ...form, agentDeviceId: 'agent-pc', model: { id: 'spark/qwen', providerId: 'spark', effort: 'high', fast: false } };
    expect(narrowOrcaWorkerProvider(elsewhere, [])).toBe(elsewhere);
  });

  it('sends a remembered engine speed as a preference', () => {
    const engine = { ...form, agent: 'acp' as const, model: { id: 'm', providerId: 'acp-plugin:example:engine', effort: null, fast: true } };
    expect(buildOrcaEnableOptions(engine)).toMatchObject({ workerAgent: 'acp', carriedFast: true });
    expect(buildOrcaEnableOptions(engine)).not.toHaveProperty('fast');
  });

  it('explains an unreachable Agent computer or share with the remote Agent wording', () => {
    expect(describeOrcaError(new Error('IPC_ERROR [DEVICE_LINK_ACCESS_REVOKED] denied'), null))
      .toBe('远程设备已取消你的访问权限');
    expect(describeOrcaError(new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] offline'), null))
      .toBe(i18n.t('session.remoteError.REMOTE_AGENT_UNAVAILABLE'));
    expect(describeOrcaError(new Error('IPC_ERROR [REMOTE_AGENT_SHARE_PAUSED] paused'), null))
      .toBe(i18n.t('session.remoteError.REMOTE_AGENT_SHARE_PAUSED'));
  });

  it('builds enable options with a derived label and only the chosen model fields', () => {
    expect(buildOrcaEnableOptions(form, 'task')).toEqual({
      workerAgent: 'codex',
      role: 'Reviewer',
      label: 'reviewer',
      workerPermissionMode: 'auto',
      delegateTask: 'task',
    });
    expect(buildOrcaEnableOptions({
      ...form,
      model: { id: 'gpt-5.5', providerId: 'openai', effort: 'high', fast: true },
    }, '  ')).toEqual({
      workerAgent: 'codex',
      role: 'Reviewer',
      label: 'reviewer',
      model: 'gpt-5.5',
      effort: 'high',
      fast: true,
      providerId: 'openai',
      workerPermissionMode: 'auto',
    });
  });

  it('restores the remembered Worker choice like the desktop create panel', () => {
    const prefs = defaultOrcaWorkerCreationPrefs();
    expect(orcaWorkerFormFromPrefs(prefs, prefs.lastAgent)).toEqual({
      role: 'developer',
      agent: 'codex',
      model: { id: 'codex/gpt-5.5', providerId: null, effort: 'high', fast: false },
      permissionMode: 'bypassPermissions',
      initialTask: '',
    });
  });

  it('converges a remembered model to what the computer can run', () => {
    const capabilities = {
      hasFastMode: true,
      availableModels: [{
        id: 'gpt-5.5', label: 'GPT', efforts: ['low', 'medium'], effortDisplayNames: {},
        defaultEffort: 'medium', supportsFastMode: false,
      }],
    };
    expect(convergeOrcaWorkerModel({ id: 'gone', providerId: null, effort: 'high', fast: false }, capabilities)).toBeNull();
    expect(convergeOrcaWorkerModel({ id: 'gpt-5.5', providerId: null, effort: 'high', fast: true }, capabilities))
      .toEqual({ id: 'gpt-5.5', providerId: null, effort: 'medium', fast: false });
    const kept = { id: 'x', providerId: null, effort: 'high', fast: true };
    expect(convergeOrcaWorkerModel(kept, null)).toBe(kept);
    expect(convergeOrcaWorkerModel(null, capabilities)).toBeNull();
  });

  it('sends only the selected group id for the first and subsequent Workers on compatible hosts', async () => {
    const selected = { ...form, modelGroup: { id: 'coding', name: 'Coding' } };
    const enabled = fakeMaker({ capabilities: {
      supportsOrcaWorkerPermissionMode: true, supportsOrcaWorkerModelGroup: true,
    } });
    await enableOrcaTeam(enabled, 'lead-1', buildOrcaEnableOptions(selected));
    await createOrcaWorker(enabled, 'lead-1', selected, []);
    expect(enabled.orca.enable).toHaveBeenCalledWith('lead-1', expect.objectContaining({ modelGroup: 'coding' }));
    expect(enabled.orca.createWorker).toHaveBeenCalledWith(expect.objectContaining({ modelGroup: 'coding' }));
    const old = fakeMaker({});
    await expect(enableOrcaTeam(old, 'lead-1', buildOrcaEnableOptions(selected))).rejects.toThrow('CHANNEL_NOT_ALLOWED');
    await expect(createOrcaWorker(old, 'lead-1', selected, [])).rejects.toThrow('CHANNEL_NOT_ALLOWED');
    expect(old.orca.enable).not.toHaveBeenCalled();
    expect(old.orca.createWorker).not.toHaveBeenCalled();
  });

  it('re-checks capabilities before enabling and refuses on downgraded hosts', async () => {
    const maker = fakeMaker({ capabilities: { supportsOrcaWorkerPermissionMode: false } });
    await expect(enableOrcaTeam(maker, 'lead-1', buildOrcaEnableOptions(form))).rejects.toThrow('CHANNEL_NOT_ALLOWED');
    expect(maker.orca.enable).not.toHaveBeenCalled();
  });

  it('treats a tunnel timeout as ambiguous and confirms the team from the Worker list', async () => {
    const maker = fakeMaker({
      orca: {
        enable: vi.fn(async () => { throw new Error('[INVOKE_TIMEOUT] timed out'); }),
        listWorkers: vi.fn(async () => [{ id: 'w-1', sessionId: 'worker-9' }]),
      },
    });
    await expect(enableOrcaTeam(maker, 'lead-1', buildOrcaEnableOptions(form))).resolves.toEqual({ workerSessionId: 'worker-9' });
    expect(maker.orca.enable).toHaveBeenCalledTimes(1);
  });

  it('confirms an already-existing team from the Worker list before treating it as started', async () => {
    const withWorker = fakeMaker({
      orca: {
        enable: vi.fn(async () => { throw new Error('[ALREADY_EXISTS] active team'); }),
        listWorkers: vi.fn(async () => [{ id: 'w-1', sessionId: 'worker-7' }]),
      },
    });
    await expect(enableOrcaTeam(withWorker, 'lead-1', buildOrcaEnableOptions(form))).resolves.toEqual({ workerSessionId: 'worker-7' });

    const teamOnly = fakeMaker({
      orca: {
        enable: vi.fn(async () => { throw new Error('[ALREADY_EXISTS] active team'); }),
        listWorkers: vi.fn(async () => []),
      },
    });
    vi.useFakeTimers();
    const pending = enableOrcaTeam(teamOnly, 'lead-1', buildOrcaEnableOptions(form));
    const assertion = expect(pending).rejects.toThrow('ALREADY_EXISTS');
    await vi.runAllTimersAsync();
    await assertion;
    vi.useRealTimers();
  });

  it('does not retry authoritative enable failures', async () => {
    const maker = fakeMaker({
      orca: { enable: vi.fn(async () => { throw new Error('[PRECONDITION_FAILED] disabled'); }) },
    });
    await expect(enableOrcaTeam(maker, 'lead-1', buildOrcaEnableOptions(form))).rejects.toThrow('PRECONDITION_FAILED');
    expect(maker.orca.listWorkers).not.toHaveBeenCalled();
  });

  it('skips labels still held by archived Workers instead of re-deriving the same one', async () => {
    const createWorker = vi.fn()
      .mockRejectedValueOnce(new Error('[DUPLICATE_LABEL] taken'))
      .mockRejectedValueOnce(new Error('[DUPLICATE_LABEL] taken'))
      .mockResolvedValueOnce({ ok: true, workerSessionId: 'worker-3' });
    const maker = fakeMaker({ orca: { createWorker, listWorkers: vi.fn(async () => []) } });
    await expect(createOrcaWorker(maker, 'lead-1', form, [])).resolves.toEqual({ workerSessionId: 'worker-3' });
    expect(createWorker.mock.calls.map((call) => call[0].label)).toEqual(['reviewer', 'reviewer-2', 'reviewer-3']);
    expect(createWorker.mock.calls[2][0]).toMatchObject({ initialTask: 'check tests', agent: 'codex' });
  });

  it('refuses to create Workers on computers that would ignore the chosen permission', async () => {
    const maker = fakeMaker({ capabilities: {} });
    await expect(createOrcaWorker(maker, 'lead-1', form, [])).rejects.toThrow('CHANNEL_NOT_ALLOWED');
    expect(maker.orca.createWorker).not.toHaveBeenCalled();
  });

  it('confirms a timed-out Worker creation by its exact label instead of retrying', async () => {
    const createWorker = vi.fn(async () => { throw new Error('[INVOKE_TIMEOUT] timed out'); });
    const landed = fakeMaker({
      orca: {
        createWorker,
        listWorkers: vi.fn(async () => [
          { id: 'w-0', sessionId: 'old', role: 'reviewer', label: 'other' },
          { id: 'w-1', sessionId: 'new', role: 'Reviewer', label: 'reviewer' },
        ]),
      },
    });
    await expect(createOrcaWorker(landed, 'lead-1', form, [])).resolves.toEqual({ workerSessionId: 'new' });
    expect(createWorker).toHaveBeenCalledTimes(1);

    const lost = fakeMaker({
      orca: {
        createWorker: vi.fn(async () => { throw new Error('[INVOKE_TIMEOUT] timed out'); }),
        listWorkers: vi.fn(async () => []),
      },
    });
    vi.useFakeTimers();
    const pending = createOrcaWorker(lost, 'lead-1', form, []);
    const assertion = expect(pending).rejects.toThrow('ORCA_CREATE_UNCONFIRMED');
    await vi.runAllTimersAsync();
    await assertion;
    vi.useRealTimers();
    expect(lost.orca.createWorker).toHaveBeenCalledTimes(1);
    expect(describeOrcaError(new Error('[ORCA_CREATE_UNCONFIRMED] x'), 'session.collab.errors.createFailed'))
      .toContain('暂时无法确认是否成功');
  });

  it('probes and confirms or marks unconfirmed when Worker creation disconnects mid-flight', async () => {
    vi.useFakeTimers();
    try {
      const disconnectError = () => new DeviceLinkError('NOT_CONNECTED', 'client stopped');
      const createLanded = vi.fn(async () => { throw disconnectError(); });
      const listLanded = vi.fn()
        .mockRejectedValueOnce(disconnectError())
        .mockResolvedValueOnce([
          { id: 'w-0', sessionId: 'other-session', role: 'reviewer', label: 'other' },
          { id: 'w-1', sessionId: 'worker-bg', role: 'Reviewer', label: 'reviewer' },
        ]);
      const landed = fakeMaker({
        orca: { createWorker: createLanded, listWorkers: listLanded },
      });
      const landedPending = createOrcaWorker(landed, 'lead-1', form, []);
      const landedAssertion = expect(landedPending).resolves.toEqual({ workerSessionId: 'worker-bg' });
      await vi.runAllTimersAsync();
      await landedAssertion;
      expect(createLanded).toHaveBeenCalledTimes(1);
      expect(listLanded).toHaveBeenCalledTimes(2);

      const normal = fakeMaker({});
      await expect(createOrcaWorker(normal, 'lead-1', form, [])).resolves.toEqual({ workerSessionId: 'worker-2' });
      expect(normal.orca.listWorkers).not.toHaveBeenCalled();

      const createUnconfirmed = vi.fn(async () => { throw disconnectError(); });
      const listUnconfirmed = vi.fn(async () => { throw disconnectError(); });
      const unconfirmed = fakeMaker({
        orca: { createWorker: createUnconfirmed, listWorkers: listUnconfirmed },
      });
      const unconfirmedPending = createOrcaWorker(unconfirmed, 'lead-1', form, []);
      const unconfirmedError = unconfirmedPending.then(() => null, (err: unknown) => err);
      await vi.runAllTimersAsync();
      const caught = await unconfirmedError;
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain('ORCA_CREATE_UNCONFIRMED');
      expect(createUnconfirmed).toHaveBeenCalledTimes(1);
      expect(describeOrcaError(caught, 'session.collab.errors.createFailed'))
        .toBe(i18n.t('session.collab.errors.ORCA_CREATE_UNCONFIRMED'));

      await i18n.changeLanguage('en');
      expect(describeOrcaError(caught, 'session.collab.errors.createFailed'))
        .toBe(i18n.t('session.collab.errors.ORCA_CREATE_UNCONFIRMED'));
      await i18n.changeLanguage('zh-CN');

      const rejected = fakeMaker({
        orca: { createWorker: vi.fn(async () => { throw new Error('[WORKER_LIMIT_HARD_EXCEEDED] full'); }) },
      });
      await expect(createOrcaWorker(rejected, 'lead-1', form, [])).rejects.toThrow('WORKER_LIMIT_HARD_EXCEEDED');
      expect(rejected.orca.listWorkers).not.toHaveBeenCalled();
    } finally {
      await i18n.changeLanguage('zh-CN');
      vi.useRealTimers();
    }
  });

  it('probes and confirms or marks unconfirmed when team enable disconnects mid-flight', async () => {
    vi.useFakeTimers();
    try {
      const disconnectError = () => new DeviceLinkError('NOT_CONNECTED', 'client stopped');
      const enableLanded = vi.fn(async () => { throw disconnectError(); });
      const listLanded = vi.fn()
        .mockRejectedValueOnce(disconnectError())
        .mockResolvedValueOnce([{ id: 'w-1', sessionId: 'worker-team-bg' }]);
      const landed = fakeMaker({
        orca: { enable: enableLanded, listWorkers: listLanded },
      });
      const landedPending = enableOrcaTeam(landed, 'lead-1', buildOrcaEnableOptions(form));
      const landedAssertion = expect(landedPending).resolves.toEqual({ workerSessionId: 'worker-team-bg' });
      await vi.runAllTimersAsync();
      await landedAssertion;
      expect(enableLanded).toHaveBeenCalledTimes(1);
      expect(listLanded).toHaveBeenCalledTimes(2);

      const normal = fakeMaker({});
      await expect(enableOrcaTeam(normal, 'lead-1', buildOrcaEnableOptions(form))).resolves.toEqual({ workerSessionId: 'worker-1' });
      expect(normal.orca.listWorkers).not.toHaveBeenCalled();

      const enableUnconfirmed = vi.fn(async () => { throw disconnectError(); });
      const listUnconfirmed = vi.fn(async () => { throw disconnectError(); });
      const unconfirmed = fakeMaker({
        orca: { enable: enableUnconfirmed, listWorkers: listUnconfirmed },
      });
      const unconfirmedPending = enableOrcaTeam(unconfirmed, 'lead-1', buildOrcaEnableOptions(form));
      const unconfirmedError = unconfirmedPending.then(() => null, (err: unknown) => err);
      await vi.runAllTimersAsync();
      const caught = await unconfirmedError;
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain('ORCA_ACTION_UNCONFIRMED');
      expect(isAutoRecoveringRemoteError(caught)).toBe(true);
      expect(enableUnconfirmed).toHaveBeenCalledTimes(1);
      expect(describeOrcaError(caught, 'session.collab.errors.startFailed'))
        .toBe(i18n.t('session.collab.errors.ORCA_ACTION_UNCONFIRMED'));

      await i18n.changeLanguage('en');
      expect(describeOrcaError(caught, 'session.collab.errors.startFailed'))
        .toBe(i18n.t('session.collab.errors.ORCA_ACTION_UNCONFIRMED'));
      await i18n.changeLanguage('zh-CN');
    } finally {
      await i18n.changeLanguage('zh-CN');
      vi.useRealTimers();
    }
  });

  it('skips reconciliation and fails directly for definitely unsent Worker create and team enable requests', async () => {
    const unsentErrors = [
      () => Object.assign(new DeviceLinkError('BACKPRESSURE', 'request expired before socket write within 15000ms'), { inFlight: false }),
      () => Object.assign(new DeviceLinkError('NOT_CONNECTED', 'client stopped'), { inFlight: false }),
      () => Object.assign(new DeviceLinkError('LINK_NOT_OPEN', 'session closed before write'), { inFlight: false }),
      () => Object.assign(new DeviceLinkError('INVOKE_TIMEOUT', 'request expired before delivery'), { inFlight: true, expiredBeforeDelivery: true }),
    ];

    for (const makeError of unsentErrors) {
      const expected = makeError();
      const createList = vi.fn(async () => [{ id: 'w-desktop', sessionId: 'worker-unrelated', role: 'Reviewer', label: 'reviewer' }]);
      const createMaker = fakeMaker({
        orca: {
          createWorker: vi.fn(async () => { throw expected; }),
          listWorkers: createList,
        },
      });
      await expect(createOrcaWorker(createMaker, 'lead-1', form, [])).rejects.toBe(expected);
      expect(createList).not.toHaveBeenCalled();

      const enableExpected = makeError();
      const enableList = vi.fn(async () => [{ id: 'w-desktop', sessionId: 'worker-unrelated', role: 'Reviewer', label: 'reviewer' }]);
      const enableMaker = fakeMaker({
        orca: {
          enable: vi.fn(async () => { throw enableExpected; }),
          listWorkers: enableList,
        },
      });
      await expect(enableOrcaTeam(enableMaker, 'lead-1', buildOrcaEnableOptions(form))).rejects.toBe(enableExpected);
      expect(enableList).not.toHaveBeenCalled();
    }
  });

  it('describes known Orca errors in the interface language', () => {
    expect(describeOrcaError(new Error('[WORKER_LIMIT_HARD_EXCEEDED] full'), 'session.collab.errors.createFailed'))
      .toBe('已达 Worker 硬上限，请先归档现有 Worker。');
    expect(describeOrcaError(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] old'), 'session.collab.errors.startFailed'))
      .toBe('电脑端版本过旧，暂不支持协同');
    expect(describeOrcaError(new Error('boom'), 'session.collab.errors.startFailed')).toContain('开启协同失败。');
  });

  it('hands a new-task start failure to the session page exactly once, including late failures', () => {
    rememberOrcaStartFailure('s-1', 'reason');
    expect(takeOrcaStartFailure('s-1')).toBe('reason');
    expect(takeOrcaStartFailure('s-1')).toBeNull();

    const seen: string[] = [];
    const unsubscribe = subscribeOrcaStartFailure((sessionId) => seen.push(sessionId));
    rememberOrcaStartFailure('s-2', 'late');
    unsubscribe();
    rememberOrcaStartFailure('s-3', 'after');
    expect(seen).toEqual(['s-2']);
  });

  it('bounds the timeout probe by an overall deadline', async () => {
    vi.useFakeTimers();
    const listWorkers = vi.fn(() => new Promise((resolve) => setTimeout(() => resolve([]), 20_000)));
    const maker = fakeMaker({
      orca: { enable: vi.fn(async () => { throw new Error('[INVOKE_TIMEOUT] timed out'); }), listWorkers },
    });
    const pending = enableOrcaTeam(maker, 'lead-1', buildOrcaEnableOptions(form));
    const assertion = expect(pending).rejects.toThrow('INVOKE_TIMEOUT');
    await vi.runAllTimersAsync();
    await assertion;
    vi.useRealTimers();
    expect(listWorkers.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('clears an explicit provider that no longer serves the chosen model before submitting', () => {
    const provider = (id: string, connected = true) => ({
      id, name: id, agents: ['codex'], connected, routing: { codex: {} }, models: { codex: [{ id: 'gpt-5.5' }] },
    }) as unknown as ProviderView;
    const chosen = { ...form, agent: 'codex' as const, model: { id: 'gpt-5.5', providerId: 'a', effort: 'high', fast: false } };
    expect(narrowOrcaWorkerProvider(chosen, [provider('a'), provider('b')])).toBe(chosen);
    expect(narrowOrcaWorkerProvider(chosen, [provider('a', false), provider('b')]).model?.providerId).toBeNull();
    const explicit = { ...chosen, modelSelectionExplicit: true };
    expect(narrowOrcaWorkerProvider(explicit, [provider('a', false), provider('b')])).toBe(explicit);
    expect(narrowOrcaWorkerProvider(chosen, null)).toBe(chosen);
  });

  it('submits minimal worker identity patches, recovers timed-out idle calls, and summarizes team state', async () => {
    expect(buildOrcaWorkerUpdatePatch(
      { role: 'developer', label: 'frontend' },
      { role: 'developer', label: 'FRONTEND' },
    )).toBeNull();
    expect(buildOrcaWorkerUpdatePatch(
      { role: 'developer', label: 'frontend' },
      { role: 'reviewer', label: 'frontend' },
    )).toEqual({ role: 'reviewer' });
    expect(buildOrcaWorkerUpdatePatch(
      { role: 'developer', label: 'frontend' },
      { role: 'developer', label: 'api-fix' },
    )).toEqual({ label: 'api-fix' });

    const maker = fakeMaker({});
    await updateOrcaWorker(maker, { leadSessionId: 'lead-1', workerId: 'w-1', role: 'reviewer' });
    expect(maker.orca.updateWorker).toHaveBeenCalledWith({
      leadSessionId: 'lead-1',
      workerId: 'w-1',
      role: 'reviewer',
    });

    await dispatchOrcaWorkerTask(maker, 'lead-1', 'worker-s1', '  Run E2E suite  ', 4200);
    expect(maker.orca.dispatchUiAssignment).toHaveBeenCalledWith('lead-1', 'worker-s1', 'Run E2E suite', 4200, false);

    const recentMsgs = Array.from({ length: 10 }, (_, idx) => ({
      role: idx % 2 === 0 ? 'user' : 'assistant',
      createdAt: new Date(10_000 + idx * 1_000).toISOString(),
    }));
    const firstSnap = resolveOrcaDispatchSnapshotBeforeMs({
      messages: recentMsgs,
      nowMs: 50_000,
      salt: 1,
    });
    expect(firstSnap).toBeGreaterThan(11_000);
    expect(firstSnap).toBeLessThanOrEqual(12_000);
    const afterRemountSnap = resolveOrcaDispatchSnapshotBeforeMs({
      messages: recentMsgs,
      nowMs: 55_000,
      salt: 2,
    });
    expect(afterRemountSnap).toBeGreaterThan(11_000);
    expect(afterRemountSnap).toBeLessThanOrEqual(12_000);
    expect(afterRemountSnap).not.toBe(firstSnap);
    const collisionAvoidedSnap = resolveOrcaDispatchSnapshotBeforeMs({
      messages: recentMsgs,
      usedSnapshotMs: new Set([firstSnap]),
      nowMs: 50_000,
      salt: 1,
    });
    expect(collisionAvoidedSnap).toBeGreaterThan(11_000);
    expect(collisionAvoidedSnap).toBeLessThanOrEqual(12_000);
    expect(collisionAvoidedSnap).not.toBe(firstSnap);
    const sessionAnchor = 20_000_000;
    const sessionFallback = resolveOrcaDispatchSnapshotBeforeMs({
      messages: [],
      session: {
        userSendAt: new Date(sessionAnchor).toISOString(),
        lastActivityAt: new Date(sessionAnchor + 5_000).toISOString(),
        updatedAt: new Date(sessionAnchor + 5_000).toISOString(),
        createdAt: new Date(sessionAnchor - 10_000).toISOString(),
      },
      nowMs: sessionAnchor + 10_000,
      salt: 1,
    });
    expect(sessionFallback).toBeGreaterThanOrEqual(sessionAnchor - 60_000 + 1);
    expect(sessionFallback).toBeLessThanOrEqual(sessionAnchor);

    const denseMinuteMsgs = [
      ...Array.from({ length: 12 }, (_, idx) => ({
        role: idx % 2 === 0 ? 'user' : 'assistant',
        createdAt: new Date(10_000_000 + idx * 2_000).toISOString(),
      })),
      { role: 'user', createdAt: new Date(10_022_500).toISOString() },
      ...Array.from({ length: 7 }, (_, offset) => ({
        role: offset % 2 === 0 ? 'assistant' : 'user',
        createdAt: new Date(10_024_500 + offset * 2_000).toISOString(),
      })),
    ];
    const denseSnapA = resolveOrcaDispatchSnapshotBeforeMs({
      messages: denseMinuteMsgs,
      nowMs: 10_050_000,
      salt: 11,
    });
    const denseSnapB = resolveOrcaDispatchSnapshotBeforeMs({
      messages: denseMinuteMsgs,
      nowMs: 10_050_000,
      salt: 29,
    });
    expect(denseSnapA).toBeGreaterThan(10_022_500);
    expect(denseSnapA).toBeLessThanOrEqual(10_024_500);
    expect(denseSnapB).toBeGreaterThan(10_022_500);
    expect(denseSnapB).toBeLessThanOrEqual(10_024_500);
    expect(denseSnapB).not.toBe(denseSnapA);

    const rapidSubSecondMsgs = Array.from({ length: 12 }, (_, idx) => ({
      role: idx % 2 === 0 ? 'user' : 'assistant',
      createdAt: new Date(10_000_000 + idx * 300).toISOString(),
    }));
    const rapidSnap = resolveOrcaDispatchSnapshotBeforeMs({
      messages: rapidSubSecondMsgs,
      nowMs: 10_050_000,
      salt: 7,
    });
    expect(rapidSnap).toBeGreaterThan(10_000_900);
    expect(rapidSnap).toBeLessThanOrEqual(10_001_200);

    const allSameMsMsgs = Array.from({ length: 10 }, (_, idx) => ({
      role: idx % 2 === 0 ? 'user' : 'assistant',
      createdAt: new Date(10_000_000).toISOString(),
    }));
    const burstSnapA = resolveOrcaDispatchSnapshotBeforeMs({
      messages: allSameMsMsgs,
      nowMs: 10_100_000,
      salt: 11,
    });
    const burstSnapB = resolveOrcaDispatchSnapshotBeforeMs({
      messages: allSameMsMsgs,
      nowMs: 10_100_000,
      salt: 29,
    });
    expect(burstSnapA).toBeGreaterThanOrEqual(10_000_000 - 60_000 + 1);
    expect(burstSnapA).toBeLessThanOrEqual(10_000_000);
    expect(burstSnapB).toBeGreaterThanOrEqual(10_000_000 - 60_000 + 1);
    expect(burstSnapB).toBeLessThanOrEqual(10_000_000);
    expect(burstSnapB).not.toBe(burstSnapA);

    const truncatedShortMsgs = [
      { role: 'user', createdAt: new Date(80_000_000).toISOString() },
      { role: 'assistant', createdAt: new Date(80_005_000).toISOString() },
      { role: 'user', createdAt: new Date(80_010_000).toISOString() },
    ];
    const truncatedByFlag = resolveOrcaDispatchSnapshotBeforeMs({
      messages: truncatedShortMsgs,
      hasOlderMessages: true,
      nowMs: 80_020_000,
      salt: 5,
    });
    expect(truncatedByFlag).toBeGreaterThan(80_000_000);
    expect(truncatedByFlag).toBeLessThanOrEqual(80_005_000);

    const truncatedByCount = resolveOrcaDispatchSnapshotBeforeMs({
      messages: truncatedShortMsgs,
      session: {
        userSendAt: new Date(80_010_000).toISOString(),
        lastActivityAt: new Date(80_010_000).toISOString(),
        updatedAt: new Date(80_010_000).toISOString(),
        createdAt: new Date(10_000_000).toISOString(),
        _count: { messages: 42 },
      },
      nowMs: 80_020_000,
      salt: 5,
    });
    expect(truncatedByCount).toBeGreaterThan(80_000_000);
    expect(truncatedByCount).toBeLessThanOrEqual(80_005_000);

    const truncatedSingleMsg = resolveOrcaDispatchSnapshotBeforeMs({
      messages: [{ role: 'user', createdAt: new Date(80_000_000).toISOString() }],
      hasOlderMessages: true,
      nowMs: 80_020_000,
      salt: 9,
    });
    expect(truncatedSingleMsg).toBeGreaterThanOrEqual(80_000_000 - 60_000 + 1);
    expect(truncatedSingleMsg).toBeLessThanOrEqual(80_000_000);

    for (const err of [
      new Error('[INVOKE_TIMEOUT] timed out'),
      new Error('[ORCA_ACTION_UNCONFIRMED] unconfirmed'),
      new Error('[DELIVERY_UNKNOWN] uncertain'),
      new Error('[REMOTE_RESULT_UNKNOWN] lost result'),
      new Error('[PEER_RESET] peer transport reset'),
      new Error('[BACKPRESSURE] queue saturated'),
      new Error('[NETWORK_ERROR] socket drop'),
      new Error('[DEVICE_UNRESPONSIVE] circuit open'),
      new Error('[DEVICE_LINK_NOT_CONNECTED] relay offline'),
      new Error('[NOT_CONNECTED] socket closed'),
      new Error('[LINK_NOT_OPEN] link closed'),
      new Error('[DEVICE_OFFLINE] peer offline'),
      new Error('Network request failed'),
      new DeviceLinkError('PEER_RESET', 'transport reset'),
      new DeviceLinkError('BACKPRESSURE', 'buffer full'),
      new DeviceLinkError('DEVICE_UNRESPONSIVE' as DeviceLinkErrorCode, 'device unresponsive'),
      Object.assign(new DeviceLinkError('INTERNAL', 'dropped while in-flight'), { inFlight: true }),
      Object.assign(new DeviceLinkError('NOT_CONNECTED', 'client stopped'), { inFlight: true }),
      Object.assign(new DeviceLinkError('BACKPRESSURE', 'request expired before socket write within 15000ms'), { inFlight: false }),
      Object.assign(new DeviceLinkError('NOT_CONNECTED', 'client stopped'), { inFlight: false }),
      Object.assign(new DeviceLinkError('INVOKE_TIMEOUT', 'request expired before delivery'), { inFlight: true, expiredBeforeDelivery: true }),
    ]) {
      expect(isOrcaDispatchOutcomeUnconfirmed(err)).toBe(true);
    }
    for (const msg of [
      '[WORKER_NOT_FOUND] gone',
      '[PRECONDITION_FAILED] wrong state',
      '[INVALID_PARAMS] bad task',
      '[DUPLICATE_LABEL] taken',
      '[CHANNEL_NOT_ALLOWED] unsupported',
      '[ACCESS_REVOKED] revoked',
      '[REMOTE_DISABLED] disabled',
    ]) {
      expect(isOrcaDispatchOutcomeUnconfirmed(new Error(msg))).toBe(false);
    }

    const idleAlreadyMaker = fakeMaker({
      orca: {
        idleWorker: vi.fn(async () => { throw new Error('[ALREADY_IDLE] worker w-1 is already idle'); }),
      },
    });
    await expect(idleOrcaWorker(idleAlreadyMaker, 'lead-1', 'w-1')).resolves.toBeUndefined();

    const idleTimeoutMaker = fakeMaker({
      orca: {
        idleWorker: vi.fn(async () => { throw new Error('[INVOKE_TIMEOUT] timed out'); }),
        listWorkers: vi.fn(async () => [{ id: 'w-1', sessionId: 's-1', status: 'idle' }]),
      },
    });
    await expect(idleOrcaWorker(idleTimeoutMaker, 'lead-1', 'w-1')).resolves.toBeUndefined();
    expect(idleTimeoutMaker.orca.idleWorker).toHaveBeenCalledTimes(1);

    const idleStillRunning = fakeMaker({
      orca: {
        idleWorker: vi.fn(async () => { throw new Error('[INVOKE_TIMEOUT] timed out'); }),
        listWorkers: vi.fn(async () => [{ id: 'w-1', sessionId: 's-1', status: 'running' }]),
      },
    });
    await expect(idleOrcaWorker(idleStillRunning, 'lead-1', 'w-1')).rejects.toThrow('ORCA_ACTION_UNCONFIRMED');

    expect(describeOrcaError(new Error('[DUPLICATE_LABEL] taken'), 'session.collab.errors.updateFailed'))
      .toBe('团队内已有同名标识，请换一个标识。');
    expect(describeOrcaError(new Error('[WORKER_STATE_CHANGED] locked'), 'session.collab.errors.updateFailed'))
      .toBe('Worker 状态已变化或标识已锁定，列表已刷新。');

    expect(summarizeOrcaTeamBar([
      { workerId: '1', sessionId: 's1', role: 'dev', label: 'a', agentKind: 'codex', model: 'gpt-5.5', status: 'running', focused: false, effort: null, title: null },
      {
        workerId: '2', sessionId: 's2', role: 'test', label: 'b', agentKind: 'claude-code', model: 'sonnet', status: 'error', focused: false, effort: null, title: null,
        executionDevice: { deviceId: 'win', deviceName: 'Win', remoteSessionId: 'rs2', reachable: true },
      },
    ])).toEqual({ total: 2, running: 1, errorCount: 1, remoteCount: 1 });
  });

  it('hides routes an SSH Lead cannot run for its Workers', () => {
    const gateway = {
      id: 'gateway', name: 'gateway', agents: ['codex'], connected: true, routing: { codex: {} },
      models: { codex: [{ id: 'gpt-5.5' }, { id: 'chatgpt/gpt-5.5' }] },
    } as unknown as ProviderView;
    const bridged = {
      id: 'bridged', name: 'bridged', agents: ['codex'], connected: true,
      routing: { codex: { wireProtocol: 'openai-chat' } }, models: { codex: [{ id: 'kimi' }] },
    } as unknown as ProviderView;
    const ssh = orcaWorkerProvidersForLead([gateway, bridged], true);
    expect(ssh[0]!.models.codex?.map((model) => model.id)).toEqual(['gpt-5.5']);
    expect(ssh[1]!.models.codex).toEqual([]);
    const local = [gateway, bridged];
    expect(orcaWorkerProvidersForLead(local, false)).toBe(local);
  });

  it('sends an explicit Fast off for a chosen model and leaves the default model to the computer', () => {
    const chosen = { ...form, agent: 'codex' as const, model: { id: 'gpt-5.5', providerId: null, effort: 'high', fast: false } };
    expect(buildOrcaEnableOptions(chosen)).toMatchObject({ model: 'gpt-5.5', fast: false });
    expect(buildOrcaEnableOptions({ ...chosen, model: null })).not.toHaveProperty('fast');
  });

  it('reconciles effort and Fast against the explicitly chosen provider, not the flattened list', () => {
    const provider = (id: string, efforts: string[], supportsFastMode: boolean) => ({
      id, name: id, agents: ['codex'], connected: true, routing: { codex: {} },
      models: { codex: [{ id: 'gpt-5.5', efforts, defaultEffort: efforts[0] ?? null, supportsFastMode }] },
    }) as unknown as ProviderView;
    const chosen = { ...form, agent: 'codex' as const, model: { id: 'gpt-5.5', providerId: 'a', effort: 'xhigh', fast: true } };
    const flat = { hasFastMode: true, availableModels: [{ id: 'gpt-5.5', efforts: ['low', 'high'], defaultEffort: 'low', supportsFastMode: false }] };
    expect(convergeOrcaWorkerModel(chosen.model, flat as never)).toEqual(chosen.model);
    expect(narrowOrcaWorkerProvider(chosen, [provider('a', ['high', 'xhigh'], true)])).toBe(chosen);
    expect(narrowOrcaWorkerProvider(chosen, [provider('a', ['medium'], false)]).model)
      .toMatchObject({ providerId: 'a', effort: 'medium', fast: false });
  });

  it('reconciles an unpinned model against the default source it will actually route to', () => {
    const provider = (id: string, efforts: string[]) => ({
      id, name: id, agents: ['codex'], connected: true, routing: { codex: {} },
      models: { codex: [{ id: 'gpt-5.5', efforts, defaultEffort: efforts[0] ?? null, supportsFastMode: false }] },
    }) as unknown as ProviderView;
    const unpinned = { ...form, agent: 'codex' as const, model: { id: 'gpt-5.5', providerId: null, effort: 'xhigh', fast: true } };
    const result = narrowOrcaWorkerProvider(unpinned, [provider('only', ['low', 'medium'])]);
    expect(result.model).toMatchObject({ providerId: null, effort: 'low', fast: false });
  });

  it('omits effort when the routed provider has no effort levels for the model', () => {
    const provider = {
      id: 'a', name: 'a', agents: ['codex'], connected: true, routing: { codex: {} },
      models: { codex: [{ id: 'gpt-5.5', efforts: [], defaultEffort: null, supportsFastMode: false }] },
    } as unknown as ProviderView;
    const chosen = { ...form, agent: 'codex' as const, model: { id: 'gpt-5.5', providerId: 'a', effort: 'high', fast: false } };
    const narrowed = narrowOrcaWorkerProvider(chosen, [provider]);
    expect(narrowed.model?.effort).toBeNull();
    expect(buildOrcaEnableOptions(narrowed)).not.toHaveProperty('effort');
  });

  it('supports acp Leads and local acp Workers while explaining legacy PLUGIN_ENGINE_CANNOT_LEAD', async () => {
    const maker = fakeMaker({});
    await expect(readOrcaCollabEntryStatus(maker, project, 'acp')).resolves.toBe('ready');
    expect(maker.getCapabilities).toHaveBeenCalledWith('codex');

    const acpWorker = {
      ...form,
      agent: 'acp' as const,
      model: { id: 'deepseek-v4', providerId: 'acp-plugin:dsh:dsh', effort: 'high', fast: false },
    };
    expect(narrowOrcaWorkerProvider(acpWorker, [])).toBe(acpWorker);
    expect(buildOrcaEnableOptions(acpWorker)).toMatchObject({
      workerAgent: 'acp',
      providerId: 'acp-plugin:dsh:dsh',
      model: 'deepseek-v4',
      effort: 'high',
      fast: false,
    });
    await enableOrcaTeam(maker, 'lead-acp', buildOrcaEnableOptions(acpWorker));
    expect(maker.orca.enable).toHaveBeenCalledWith('lead-acp', expect.objectContaining({
      workerAgent: 'acp',
      providerId: 'acp-plugin:dsh:dsh',
      model: 'deepseek-v4',
    }));
    await createOrcaWorker(maker, 'lead-acp', acpWorker, []);
    expect(maker.orca.createWorker).toHaveBeenCalledWith(expect.objectContaining({
      agent: 'acp',
      providerId: 'acp-plugin:dsh:dsh',
      model: 'deepseek-v4',
    }));
    expect(describeOrcaError(new Error('[PLUGIN_ENGINE_CANNOT_LEAD] old host'), 'session.collab.errors.startFailed'))
      .toBe(i18n.t('session.collab.errors.PLUGIN_ENGINE_CANNOT_LEAD'));
  });

  it('sends explicit route effort without a concrete model override for a local Worker', () => {
    const routedWorker = {
      ...form,
      model: { id: 'gpt-5.5', providerId: 'openai', effort: 'medium', fast: true },
      modelGroup: { id: 'route-daily', name: 'Daily Mix', effort: 'high' },
    };
    expect(buildOrcaEnableOptions(routedWorker)).toMatchObject({
      modelGroup: 'route-daily',
      effort: 'high',
    });
    expect(buildOrcaEnableOptions(routedWorker)).not.toHaveProperty('model');
    expect(buildOrcaEnableOptions(routedWorker)).not.toHaveProperty('providerId');
    expect(buildOrcaEnableOptions(routedWorker)).not.toHaveProperty('fast');
  });
});

it.each([
  ['stays closed', Infinity, 3],
  ['is opened again within seconds', 2, 3],
])('confirms a new worker with at most two retries when the app %s', async (_case, failures, reads) => {
  vi.useFakeTimers();
  try {
    let calls = 0;
    const listWorkers = vi.fn(async () => {
      if (calls++ < failures) throw new Error('[IPC_ERROR] CINDY_UPSTREAM_DISCONNECTED');
      return [{ id: 'w-1', sessionId: 'new', role: 'Reviewer', label: 'reviewer' }];
    });
    const maker = fakeMaker({ orca: {
      enable: vi.fn(async () => { throw new Error('[INVOKE_TIMEOUT] timed out'); }), listWorkers,
    } });
    const settled = enableOrcaTeam(maker, 'lead-1', { workerAgent: 'codex' } as never).then(
      (value) => value, (error: Error) => error.message);
    await vi.runAllTimersAsync();
    expect(await settled).toEqual(failures === Infinity ? '[INVOKE_TIMEOUT] timed out' : { workerSessionId: 'new' });
    expect(listWorkers).toHaveBeenCalledTimes(reads);
  } finally {
    vi.useRealTimers();
  }
});
