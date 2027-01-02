import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  webContentsSend: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: h.webContentsSend } }],
  },
  webContents: { fromId: () => undefined },
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { DesktopCommandRegistry } from '../registry.js';
import { registerBuiltinDesktopCommands } from '../builtins.js';

type Payload = Record<string, unknown>;

function sentPayloads(): Payload[] {
  return h.webContentsSend.mock.calls.map((c) => c[1] as Payload);
}

function makeHarness(overrides?: {
  remoteInvoke?: (deviceId: string, channel: string, args: unknown[]) => Promise<unknown>;
  isLearnEnabled?: () => boolean;
  isLearnEnabledForListing?: () => boolean;
}) {
  const registry = new DesktopCommandRegistry();
  const goalController = { setGoal: vi.fn(), clearGoal: vi.fn() };
  const learnController = { startLearn: vi.fn(async () => ({ runId: 'local-run' })) };
  const remoteInvoke = vi.fn(overrides?.remoteInvoke ?? (async () => ({})));
  registerBuiltinDesktopCommands(registry, {
    getGoalController: () => goalController as never,
    getLearnController: () => learnController as never,
    isLearnEnabled: overrides?.isLearnEnabled ?? (() => true),
    isLearnEnabledForListing: overrides?.isLearnEnabledForListing,
    remoteInvoke,
  });
  return { registry, goalController, learnController, remoteInvoke };
}

beforeEach(() => {
  h.webContentsSend.mockClear();
});

describe('/clear help text', () => {
  it('lists the fixed description in the catalog', () => {
    const { registry } = makeHarness();
    expect(registry.list().find((command) => command.name === 'clear')?.description).toBe(
      'Resets the context in this session and removes earlier messages from the chat view. This does not erase saved messages. Queued messages that have not been sent may be discarded. The session stays in the sidebar.',
    );
  });
});

describe('/issue command description', () => {
  it('follows the main UI locale', async () => {
    const { setMainLocale } = await import('../../i18n.desktop.js');
    setMainLocale('zh-CN');
    try {
      const { registry } = makeHarness();
      const issue = registry.list().find((command) => command.name === 'issue');
      expect(issue?.description).toContain('反馈');
      expect(issue?.description).toContain('/issue [');
    } finally {
      setMainLocale('en');
    }
  });
});

describe('/cindy-make composer entry', () => {
  it('stays out of the built-in catalog while Cindy Make is disabled', () => {
    const { registry } = makeHarness();
    expect(registry.list().some((command) => command.name === 'cindy-make')).toBe(false);
    expect(registry.list().some((command) => command.name === 'cindy-maker')).toBe(false);
    expect(registry.list().some((command) => command.name === 'learn')).toBe(true);
  });

  it.each([undefined, 'remote-device'])(
    'rejects unbound IPC without broadcasting or routing (%s)',
    async (deviceId) => {
      const { registry, remoteInvoke } = makeHarness();
      await expect(registry.execute('cindy-make', { sessionId: 'source', deviceId })).rejects.toThrow(
        'unknown command "/cindy-make"',
      );
      expect(h.webContentsSend).not.toHaveBeenCalled();
      expect(remoteInvoke).not.toHaveBeenCalled();
    },
  );
});

describe('/learn SSH fallback', () => {
  it('routes to the local Learn host for an SSH-backed session', async () => {
    const { registry, learnController, remoteInvoke } = makeHarness();
    await registry.execute('learn', { sessionId: 'ssh-session', args: '学习部署流程' });
    expect(learnController.startLearn).toHaveBeenCalledWith({
      input: '学习部署流程',
      sourceKind: 'freetext',
      originSessionId: 'ssh-session',
    });
    expect(remoteInvoke).not.toHaveBeenCalled();
    expect(sentPayloads().at(-1)).toMatchObject({ command: 'learn', learnRunId: 'local-run' });
  });

  it('follows the Learn Skill activation preference', async () => {
    const { registry } = makeHarness({ isLearnEnabled: () => false });
    expect(registry.list().some((command) => command.name === 'learn')).toBe(false);
    await expect(registry.execute('learn', { sessionId: 'ssh-session' })).rejects.toThrow(
      'unknown command "/learn"',
    );
  });

  it('lists Learn from its preference and checks availability only on execution', async () => {
    const enabled = vi.fn(() => false);
    const { registry, learnController } = makeHarness({
      isLearnEnabled: enabled,
      isLearnEnabledForListing: () => true,
    });
    expect(registry.list()).toContainEqual(expect.objectContaining({ name: 'learn' }));
    expect(enabled).not.toHaveBeenCalled();
    await expect(registry.execute('learn', { sessionId: 'ssh-session' })).rejects.toThrow('unknown command');
    expect(enabled).toHaveBeenCalledTimes(1);
    expect(learnController.startLearn).not.toHaveBeenCalled();
  });

  it('keeps the remote fallback when only the controlling host disabled Learn', async () => {
    const { registry, learnController, remoteInvoke } = makeHarness({
      isLearnEnabled: () => false,
      remoteInvoke: async () => ({ runId: 'remote-run' }),
    });

    expect(registry.list({ deviceId: 'dev-1' })).toContainEqual(
      expect.objectContaining({ name: 'learn' }),
    );
    await registry.execute('learn', {
      sessionId: 'remote-session',
      deviceId: 'dev-1',
      args: '学习远程流程',
    });

    expect(remoteInvoke).toHaveBeenCalledWith('dev-1', 'learn:start', [{
      input: '学习远程流程',
      sourceKind: 'freetext',
      originSessionId: 'remote-session',
    }]);
    expect(learnController.startLearn).not.toHaveBeenCalled();
  });
});

describe('/goal 远程路由', () => {
  it('deviceId + objective → 隧道 maker:goal:set,不触本机 controller', async () => {
    const { registry, goalController, remoteInvoke } = makeHarness();
    await registry.execute('goal', { sessionId: 'rs', deviceId: 'dev-1', args: '目标 X' });
    expect(remoteInvoke).toHaveBeenCalledWith('dev-1', 'maker:goal:set', [
      { sessionId: 'rs', objective: '目标 X' },
    ]);
    expect(goalController.setGoal).not.toHaveBeenCalled();
    expect(sentPayloads().at(-1)).toMatchObject({ command: 'goal', goalAction: 'set' });
  });

  it('deviceId + clear → 隧道 maker:goal:clear', async () => {
    const { registry, goalController, remoteInvoke } = makeHarness();
    await registry.execute('goal', { sessionId: 'rs', deviceId: 'dev-1', args: 'clear' });
    expect(remoteInvoke).toHaveBeenCalledWith('dev-1', 'maker:goal:clear', ['rs']);
    expect(goalController.clearGoal).not.toHaveBeenCalled();
    expect(sentPayloads().at(-1)).toMatchObject({ command: 'goal', goalAction: 'cleared' });
  });

  it('本机会话(无 deviceId)仍走本机 controller', async () => {
    const { registry, goalController, remoteInvoke } = makeHarness();
    await registry.execute('goal', { sessionId: 'ls', args: '目标 Y' });
    expect(goalController.setGoal).toHaveBeenCalledWith({ sessionId: 'ls', objective: '目标 Y' });
    expect(remoteInvoke).not.toHaveBeenCalled();
  });

  it('被控端版本过旧(CHANNEL_NOT_ALLOWED)→ remote-unsupported', async () => {
    const { registry } = makeHarness({
      remoteInvoke: async () => {
        throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel not allowed');
      },
    });
    await registry.execute('goal', { sessionId: 'rs', deviceId: 'dev-1', args: '目标 X' });
    expect(sentPayloads().at(-1)).toMatchObject({ command: 'goal', error: 'remote-unsupported' });
  });
});

describe('/cmd 远程路由', () => {
  it('deviceId → 隧道 desktop-cmd:run,结果回灌 /cmd 卡', async () => {
    const remoteResult = {
      cmdLine: 'ls',
      cwd: '/remote/dir',
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      elapsedMs: 5,
      timedOut: false,
    };
    const { registry, remoteInvoke } = makeHarness({ remoteInvoke: async () => remoteResult });
    await registry.execute('cmd', {
      sessionId: 'rs',
      deviceId: 'dev-1',
      workingDir: '/remote/dir',
      args: 'ls',
    });
    expect(remoteInvoke).toHaveBeenCalledWith('dev-1', 'desktop-cmd:run', [
      { cmdLine: 'ls', cwd: '/remote/dir' },
    ]);
    expect(sentPayloads().at(-1)).toMatchObject({ command: 'cmd', result: remoteResult });
  });

  it('隧道失败 → 结果卡带 spawnError(不 throw、不静默)', async () => {
    const { registry } = makeHarness({
      remoteInvoke: async () => {
        throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] device offline');
      },
    });
    await registry.execute('cmd', {
      sessionId: 'rs',
      deviceId: 'dev-1',
      workingDir: '/remote/dir',
      args: 'ls',
    });
    const last = sentPayloads().at(-1) as { result?: { exitCode: number; spawnError?: string } };
    expect(last?.result?.exitCode).toBe(-1);
    expect(last?.result?.spawnError).toContain('DEVICE_LINK_DEVICE_OFFLINE');
  });
});

describe('/goal 和 /learn 执行结果 accepted 契约', () => {
  it('/goal 缺少 sessionId、controller 不可用或执行失败时返回 accepted: false，成功时返回 accepted: true', async () => {
    const { registry, goalController } = makeHarness();

    await expect(registry.execute('goal', { args: '完成迁移' })).resolves.toEqual({ accepted: false });
    expect(sentPayloads().at(-1)).toMatchObject({ command: 'goal', error: 'goal-no-session' });

    await expect(registry.execute('goal', { sessionId: 's1', args: '' })).resolves.toEqual({ accepted: true });
    expect(sentPayloads().at(-1)).toMatchObject({ command: 'goal', goalAction: 'open-dialog' });

    await expect(registry.execute('goal', { sessionId: 's1', args: '完成迁移' })).resolves.toEqual({ accepted: true });
    expect(sentPayloads().at(-1)).toMatchObject({ command: 'goal', goalAction: 'set' });

    await expect(registry.execute('goal', { sessionId: 's1', args: 'clear' })).resolves.toEqual({ accepted: true });
    expect(sentPayloads().at(-1)).toMatchObject({ command: 'goal', goalAction: 'cleared' });

    goalController.setGoal.mockRejectedValueOnce(new Error('goal busy'));
    await expect(registry.execute('goal', { sessionId: 's1', args: '完成迁移' })).resolves.toEqual({ accepted: false });
    expect(sentPayloads().at(-1)).toMatchObject({ command: 'goal', error: 'goal-failed' });

    goalController.clearGoal.mockRejectedValueOnce(new Error('clear failed'));
    await expect(registry.execute('goal', { sessionId: 's1', args: 'clear' })).resolves.toEqual({ accepted: false });
    expect(sentPayloads().at(-1)).toMatchObject({ command: 'goal', error: 'goal-failed' });

    const remoteUnsupported = makeHarness({
      remoteInvoke: async () => {
        throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel not allowed');
      },
    });
    await expect(
      remoteUnsupported.registry.execute('goal', { sessionId: 'rs', deviceId: 'dev-1', args: '目标 X' }),
    ).resolves.toEqual({ accepted: false });
    expect(sentPayloads().at(-1)).toMatchObject({ command: 'goal', error: 'remote-unsupported' });

    const noControllerRegistry = new DesktopCommandRegistry();
    registerBuiltinDesktopCommands(noControllerRegistry, {
      getGoalController: () => null,
      getLearnController: () => null,
      isLearnEnabled: () => true,
      remoteInvoke: vi.fn(async () => ({})),
    });
    await expect(
      noControllerRegistry.execute('goal', { sessionId: 's1', args: '完成迁移' }),
    ).resolves.toEqual({ accepted: false });
    expect(sentPayloads().at(-1)).toMatchObject({ command: 'goal', error: 'goal-failed' });
  });

  it('/learn 参数不足、controller 不可用、LEARN_BUSY 或失败时返回 accepted: false，成功时返回 accepted: true', async () => {
    const { registry, learnController } = makeHarness();

    await expect(registry.execute('learn', {})).resolves.toEqual({ accepted: false });
    expect(sentPayloads().at(-1)).toMatchObject({ command: 'learn', error: 'learn-usage' });

    await expect(registry.execute('learn', { sessionId: 's1', args: '学习流程' })).resolves.toEqual({
      accepted: true,
    });
    expect(sentPayloads().at(-1)).toMatchObject({ command: 'learn', learnRunId: 'local-run' });

    learnController.startLearn.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'LEARN_BUSY' }));
    await expect(registry.execute('learn', { sessionId: 's1', args: '学习流程' })).resolves.toEqual({
      accepted: false,
    });
    expect(sentPayloads().at(-1)).toMatchObject({ command: 'learn', error: 'learn-busy' });

    learnController.startLearn.mockRejectedValueOnce(new Error('learn crashed'));
    await expect(registry.execute('learn', { sessionId: 's1', args: '学习流程' })).resolves.toEqual({
      accepted: false,
    });
    expect(sentPayloads().at(-1)).toMatchObject({ command: 'learn', error: 'learn-failed' });

    const remoteUnsupported = makeHarness({
      remoteInvoke: async () => {
        throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel not allowed');
      },
    });
    await expect(
      remoteUnsupported.registry.execute('learn', { sessionId: 'rs', deviceId: 'dev-1', args: '学习流程' }),
    ).resolves.toEqual({ accepted: false });
    expect(sentPayloads().at(-1)).toMatchObject({ command: 'learn', error: 'remote-unsupported' });

    const noControllerRegistry = new DesktopCommandRegistry();
    registerBuiltinDesktopCommands(noControllerRegistry, {
      getGoalController: () => null,
      getLearnController: () => null,
      isLearnEnabled: () => true,
      remoteInvoke: vi.fn(async () => ({})),
    });
    await expect(
      noControllerRegistry.execute('learn', { sessionId: 's1', args: '学习流程' }),
    ).resolves.toEqual({ accepted: false });
    expect(sentPayloads().at(-1)).toMatchObject({ command: 'learn', error: 'learn-failed' });
  });
});
