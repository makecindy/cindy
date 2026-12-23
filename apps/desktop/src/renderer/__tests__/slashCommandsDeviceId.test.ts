import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAllCommands, type UnifiedCommand } from '@/lib/slashCommands';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

beforeEach(() => {
  vi.unstubAllGlobals();
});

function c(name: string, kind: string) {
  return { name, kind } as unknown as import('@cindy/maker-core').UnifiedCommand;
}

function stubElectron() {
  const listDesktopCommands = vi.fn(async () => ({
    success: true,
    commands: [c('help', 'desktop'), c('goal', 'desktop'), c('learn', 'desktop')],
  }));
  const listAgentCommands = vi.fn(async () => ({
    success: true,
    commands: [c('compact', 'agent-builtin')],
  } as {
    success: boolean;
    commands: import('@cindy/maker-core').UnifiedCommand[];
    runtimeStatus?: import('../../shared/piPackages').PiPackageCommandRuntimeStatus;
  }));
  const listAgentSkills = vi.fn(async () => ({
    success: true,
    skills: [c('learn', 'agent-skill'), c('localskill', 'agent-skill')],
  }));
  const invoke = vi.fn(async (_deviceId: string, channel: string, args?: unknown[]) => {
    if (channel === 'maker:list-agent-commands') {
      return args?.[0] === 'pi'
        ? {
            success: true,
            commands: [c('host-extension-cmd', 'agent-builtin')],
            runtimeStatus: 'loaded',
          }
        : { success: true, commands: [c('host-cmd', 'agent-builtin')] };
    }
    if (channel === 'maker:list-agent-skills') {
      return { success: true, skills: [c('learn', 'agent-skill'), c('host-skill', 'agent-skill')] };
    }
    return { success: false };
  });
  vi.stubGlobal('window', {
    electronAPI: {
      maker: { listDesktopCommands, listAgentCommands, listAgentSkills },
      deviceLink: { invoke },
    },
  });
  return { listDesktopCommands, listAgentCommands, listAgentSkills, invoke };
}

describe('loadAllCommands deviceId', () => {
  it('does not read commands until task context is ready, then loads the real scope', async () => {
    const s = stubElectron();
    expect(await loadAllCommands('claude-code', null, {
      sessionId: 'hydrating', contextReady: false,
    })).toEqual([]);
    expect(s.listDesktopCommands).not.toHaveBeenCalled();
    expect(s.listAgentCommands).not.toHaveBeenCalled();
    expect(s.listAgentSkills).not.toHaveBeenCalled();
    expect(s.invoke).not.toHaveBeenCalled();
    const commands = await loadAllCommands('codex', '/real-project', {
      sessionId: 'hydrating', contextReady: true,
    });
    expect(commands.some(command => command.name === 'localskill')).toBe(true);
    expect(s.listAgentSkills).toHaveBeenCalledTimes(1);
    expect(s.listAgentSkills).toHaveBeenCalledWith('codex', {
      workingDir: '/real-project', sessionId: 'hydrating',
    });
  });

  it.each([undefined, 'shared-read'])('shares a trailing refresh during a slow scan (session %s)', async (sessionId) => {
    const s = stubElectron();
    let finishOld!: (value: Awaited<ReturnType<typeof s.listAgentSkills>>) => void;
    let finishFresh!: typeof finishOld;
    s.listAgentSkills.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { finishFresh = resolve; }));
    const first = loadAllCommands('claude-code', '/w', { sessionId });
    const second = loadAllCommands('claude-code', '/w', { sessionId });
    expect(s.listAgentSkills).toHaveBeenCalledTimes(1);
    const refresh = loadAllCommands('claude-code', '/w', { sessionId, forceReload: true });
    const repeated = loadAllCommands('claude-code', '/w', { sessionId, forceReload: true });
    expect(s.listAgentSkills).toHaveBeenCalledTimes(1);
    finishOld({ success: true, skills: [c('old', 'agent-skill')] });
    expect((await first).some((x) => x.name === 'old')).toBe(true);
    expect((await second).some((x) => x.name === 'old')).toBe(true);
    const duringRefresh = loadAllCommands('claude-code', '/w', { sessionId });
    expect(s.listAgentSkills).toHaveBeenCalledTimes(2);
    finishFresh({ success: true, skills: [c('fresh', 'agent-skill')] });
    for (const result of await Promise.all([refresh, repeated, duringRefresh])) {
      expect(result.some((x) => x.name === 'fresh')).toBe(true);
      expect(result.some((x) => x.name === 'old')).toBe(false);
    }
    expect((await loadAllCommands('claude-code', '/w', { sessionId }))
      .some((x) => x.name === 'localskill')).toBe(true);
    expect(s.listAgentSkills).toHaveBeenCalledTimes(3);
  });

  it('does not share skill reads across a task, folder, agent or device boundary', async () => {
    const s = stubElectron();
    const results = await Promise.all([
      loadAllCommands('claude-code', '/w', { sessionId: 'one' }),
      loadAllCommands('claude-code', '/w', { sessionId: 'two' }),
      loadAllCommands('claude-code', '/other', { sessionId: 'one' }),
      loadAllCommands('codex', '/w', { sessionId: 'one' }),
      loadAllCommands('claude-code', '/w', { sessionId: 'one' }, 'remote-one'),
      loadAllCommands('claude-code', '/w', { sessionId: 'one' }, 'remote-two'),
    ]);
    expect(s.listAgentSkills).toHaveBeenCalledTimes(4);
    expect(s.invoke.mock.calls.filter((call) => call[1] === 'maker:list-agent-skills')).toHaveLength(2);
    expect(results.slice(0, 4).every((commands) => commands.some((x) => x.name === 'localskill'))).toBe(true);
    expect(results.slice(4).every((commands) => commands.some((x) => x.name === 'host-skill'))).toBe(true);
  });

  it('drops a queued refresh when the data owner changes', async () => {
    const s = stubElectron();
    let finish!: (value: Awaited<ReturnType<typeof s.listAgentSkills>>) => void;
    s.listAgentSkills.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const first = loadAllCommands('codex', '/w');
    const queued = loadAllCommands('codex', '/w', { forceReload: true });
    setDataOwnerGeneration('next-owner');
    try {
      const next = await loadAllCommands('codex', '/w');
      expect(next.some(command => command.name === 'localskill')).toBe(true);
      finish({ success: true, skills: [] });
      await first;
      expect((await queued).some(command => command.kind === 'agent-skill')).toBe(false);
      expect(s.listAgentSkills).toHaveBeenCalledTimes(2);
    } finally {
      setDataOwnerGeneration(null);
    }
  });

  it('retries after a shared skill read fails', async () => {
    const s = stubElectron();
    s.listAgentSkills.mockRejectedValueOnce(new Error('temporarily disconnected'));
    const results = await Promise.all([
      loadAllCommands('claude-code', '/w', { sessionId: 'retry-read' }),
      loadAllCommands('claude-code', '/w', { sessionId: 'retry-read' }),
    ]);
    expect(s.listAgentSkills).toHaveBeenCalledTimes(1);
    expect(results.every((commands) => commands.some((x) => x.name === 'help'))).toBe(true);
    expect(results.every((commands) => !commands.some((x) => x.name === 'localskill'))).toBe(true);
    expect((await loadAllCommands('claude-code', '/w', { sessionId: 'retry-read' }))
      .some((x) => x.name === 'localskill')).toBe(true);
    expect(s.listAgentSkills).toHaveBeenCalledTimes(2);
  });

  it('本地会话(无 deviceId):三源全本地,不碰隧道', async () => {
    const s = stubElectron();
    const cmds = await loadAllCommands('claude-code', '/w', { sessionId: 'local-session' });
    expect(s.invoke).not.toHaveBeenCalled();
    expect(s.listAgentCommands).toHaveBeenCalledWith('claude-code', { sessionId: 'local-session' });
    expect(s.listAgentSkills).toHaveBeenCalledWith('claude-code', {
      workingDir: '/w',
      sessionId: 'local-session',
    });
    expect(cmds.map((x) => x.name).sort()).toEqual([
      'compact', 'goal', 'help', 'learn', 'localskill',
    ]);
  });

  it('本地 Claude 新对话 workingDir=null 时仍加载全局 skills', async () => {
    const s = stubElectron();
    const cmds = await loadAllCommands('claude-code', null);

    expect(s.invoke).not.toHaveBeenCalled();
    expect(s.listAgentSkills).toHaveBeenCalledWith('claude-code', {});
    expect(cmds.some((x) => x.name === 'localskill')).toBe(true);
  });

  it('SSH remote 用 skipAgentSkills 显式关闭控制端本机 skill 扫描', async () => {
    const s = stubElectron();
    const cmds = await loadAllCommands('claude-code', null, { skipAgentSkills: true });

    expect(s.listAgentSkills).not.toHaveBeenCalled();
    expect(s.invoke).not.toHaveBeenCalledWith(
      expect.anything(),
      'maker:list-agent-skills',
      expect.anything(),
    );
    expect(cmds.some((x) => x.kind === 'agent-skill')).toBe(false);
    expect(cmds).toContainEqual(expect.objectContaining({ name: 'learn', kind: 'desktop' }));
  });

  it('SSH remote 新 Pi 对话不请求控制端本机包预览', async () => {
    const s = stubElectron();
    await loadAllCommands('pi', null, {
      skipAgentSkills: true,
      allowManagedPiPackagePreview: false,
    });

    expect(s.listAgentCommands).toHaveBeenCalledWith('pi', {
      allowManagedPiPackagePreview: false,
    });
  });

  it('reports a pending Pi runtime catalog so the open palette can retry', async () => {
    const s = stubElectron();
    s.listAgentCommands.mockResolvedValueOnce({
      success: true,
      commands: [c('compact', 'agent-builtin')],
      runtimeStatus: 'pending',
    });
    const onPiRuntimeStatus = vi.fn();

    await loadAllCommands('pi', null, {
      sessionId: 'pi-session',
      onPiRuntimeStatus,
    });

    expect(onPiRuntimeStatus).toHaveBeenCalledWith('pending');
  });

  it('本地 Codex 新对话 workingDir=null 时仍加载全局 skills', async () => {
    const s = stubElectron();
    const cmds = await loadAllCommands('codex', null);

    expect(s.listAgentSkills).toHaveBeenCalledWith('codex', {});
    expect(cmds.some((x) => x.name === 'localskill')).toBe(true);
  });

  it('远程会话:agent-builtin / agent-skill 走隧道,desktop 仍本地', async () => {
    const s = stubElectron();
    const cmds = await loadAllCommands(
      'claude-code',
      '/host/path',
      { sessionId: 'remote-session' },
      'dev-1',
    );
    expect(s.listDesktopCommands).toHaveBeenCalledWith({ deviceId: 'dev-1' });
    expect(s.listAgentCommands).not.toHaveBeenCalled();
    expect(s.listAgentSkills).not.toHaveBeenCalled();
    expect(s.invoke).toHaveBeenCalledWith('dev-1', 'maker:list-agent-commands', [
      'claude-code',
      { sessionId: 'remote-session' },
    ]);
    expect(s.invoke).toHaveBeenCalledWith('dev-1', 'maker:list-agent-skills', [
      'claude-code',
      { workingDir: '/host/path', sessionId: 'remote-session' },
    ]);
    expect(cmds.map((x) => x.name).sort()).toEqual([
      'goal', 'help', 'host-cmd', 'host-skill', 'learn',
    ]);
    expect(cmds.some((x) => x.name === 'goal')).toBe(true);
  });

  it('device-link Claude 新对话 workingDir=null 时从被控端加载全局 skills', async () => {
    const s = stubElectron();
    const cmds = await loadAllCommands('claude-code', null, undefined, 'dev-1');

    expect(s.listAgentSkills).not.toHaveBeenCalled();
    expect(s.invoke).toHaveBeenCalledWith('dev-1', 'maker:list-agent-skills', [
      'claude-code',
      {},
    ]);
    expect(cmds.some((x) => x.name === 'host-skill')).toBe(true);
  });

  it('device-link Pi 直接使用被控主机 runtime 返回的扩展命令', async () => {
    const s = stubElectron();
    const onPiRuntimeStatus = vi.fn();
    const cmds = await loadAllCommands(
      'pi',
      '/host/path',
      { sessionId: 'host-pi-session', onPiRuntimeStatus },
      'dev-1',
    );

    expect(s.listAgentCommands).not.toHaveBeenCalled();
    expect(s.invoke).toHaveBeenCalledWith('dev-1', 'maker:list-agent-commands', [
      'pi',
      { sessionId: 'host-pi-session' },
    ]);
    expect(cmds.some((x) => x.name === 'host-extension-cmd')).toBe(true);
    expect(cmds.some((x) => x.name === 'compact')).toBe(false);
    expect(onPiRuntimeStatus).toHaveBeenCalledWith('loaded');
  });

  it('reuses a warm remote slash command cache and bypasses it on forceReload', async () => {
    const s = stubElectron();
    const first = await loadAllCommands(
      'claude-code',
      '/host/path',
      { sessionId: 'remote-cache-session' },
      'dev-1',
    );
    const second = await loadAllCommands(
      'claude-code',
      '/host/path',
      { sessionId: 'remote-cache-session' },
      'dev-1',
    );
    expect(first.map((x) => x.name)).toEqual(second.map((x) => x.name));
    expect(s.invoke.mock.calls.filter((call) => call[1] === 'maker:list-agent-commands')).toHaveLength(1);
    expect(s.invoke.mock.calls.filter((call) => call[1] === 'maker:list-agent-skills')).toHaveLength(1);

    await loadAllCommands(
      'claude-code',
      '/host/path',
      { sessionId: 'remote-cache-session', forceReload: true },
      'dev-1',
    );
    expect(s.invoke.mock.calls.filter((call) => call[1] === 'maker:list-agent-commands')).toHaveLength(2);
    expect(s.invoke.mock.calls.filter((call) => call[1] === 'maker:list-agent-skills')).toHaveLength(2);
  });

  it('deduplicates concurrent desktop, agent-builtin, and skill IPCs for the same task switch while keeping review checks uncached', async () => {
    const s = stubElectron();
    let releaseDesktop!: (value: { success: boolean; commands: UnifiedCommand[] }) => void;
    let releaseBuiltin!: (value: { success: boolean; commands: UnifiedCommand[] }) => void;
    let releaseSkills!: (value: { success: boolean; skills: UnifiedCommand[] }) => void;
    s.listDesktopCommands.mockImplementationOnce(() => new Promise((resolve) => { releaseDesktop = resolve; }));
    s.listAgentCommands.mockImplementationOnce(() => new Promise((resolve) => { releaseBuiltin = resolve; }));
    s.listAgentSkills.mockImplementationOnce(() => new Promise((resolve) => { releaseSkills = resolve; }));

    const opts = { sessionId: 'dedup-all-three', allowManagedPiPackagePreview: true };
    const fromSessionView = loadAllCommands('claude-code', '/w', opts);
    const fromChatInput = loadAllCommands('claude-code', '/w', opts);
    expect(s.listDesktopCommands).toHaveBeenCalledTimes(1);
    expect(s.listAgentCommands).toHaveBeenCalledTimes(1);
    expect(s.listAgentSkills).toHaveBeenCalledTimes(1);

    const reviewCheck = loadAllCommands('claude-code', '/w', {
      sessionId: 'dedup-all-three',
      requireReviewAvailability: true,
    });
    expect(s.listDesktopCommands).toHaveBeenCalledTimes(2);

    releaseDesktop({ success: true, commands: [c('help', 'desktop')] });
    releaseBuiltin({ success: true, commands: [c('compact', 'agent-builtin')] });
    releaseSkills({ success: true, skills: [c('localskill', 'agent-skill')] });

    const [r1, r2, r3] = await Promise.all([fromSessionView, fromChatInput, reviewCheck]);
    expect(r1.map((x) => x.name)).toEqual(r2.map((x) => x.name));
    expect(r3.some((x) => x.name === 'help')).toBe(true);
  });
});

it('lists the official Learn Skill only when the connected Host serves its runtime', async () => {
  const { listAgentSkills } = stubElectron();
  window.electronAPI.hostClientMode = true;
  const skills = [{ ...c('learn', 'agent-skill'), builtIn: true }];
  listAgentSkills.mockResolvedValueOnce({ success: true, skills });
  const oldHost = await loadAllCommands('claude-code', '/fixture/learn-old');
  expect(oldHost.some(item => item.name === 'learn' && item.kind === 'agent-skill')).toBe(false);
  listAgentSkills.mockImplementationOnce(async () => ({ success: true, skills, learnRuntime: true }));
  const newHost = await loadAllCommands('claude-code', '/fixture/learn-new');
  expect(newHost.some(item => item.name === 'learn' && item.kind === 'agent-skill')).toBe(true);
});
