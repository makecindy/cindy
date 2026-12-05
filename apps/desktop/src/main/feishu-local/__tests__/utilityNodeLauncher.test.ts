import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fork: vi.fn(),
}));

vi.mock('electron', () => ({
  utilityProcess: { fork: mocks.fork },
}));

vi.mock('../../cindy-brain/nodeRuntimeProcessAdapter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cindy-brain/nodeRuntimeProcessAdapter.js')>();
  return {
    ...actual,
    adaptPluginNodeProcess: (child: unknown) => child,
  };
});

import { launchFeishuLocalNodeWithUtilityProcess } from '../utilityNodeLauncher.desktop.js';

function fakeUtilityChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    postMessage: ReturnType<typeof vi.fn>;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.postMessage = vi.fn();
  child.kill = vi.fn(() => true);
  return child;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe('Feishu local CLI Desktop Node launcher environment', () => {
  // 测试价值
  // - 生产入口与可观察结果：直接调用注入共享端口的 utilityProcess launcher，校验 fork 的 child env 中不出现父进程 LARKSUITE_CLI_* 覆盖值。
  // - Bug／规则依据：nodePort.ts 的 baseEnv() 按账号剥离 LARKSUITE_CLI_*；desktopPort 的 launcher 若继承 process.env 会恢复这些覆盖值，破坏账号隔离。Codex P1（PR #11697 discussion_r4810716992）。
  // - 现有覆盖缺口：Desktop credentials 测试只验证 launcher 被注入，没有启动 fork 并检查 env。
  // - 最小失败输入：父进程有 LARKSUITE_CLI_PROFILE/LARKSUITE_CLI_HOME，调用方传入已过滤 env；修复前 fork env 含父进程覆盖值。
  // - tier：unit（electron utilityProcess 与 worker adapter 均为内存桩，不启动真实进程）。
  // - 实测耗时：pnpm --filter desktop exec vitest run src/main/feishu-local/__tests__/utilityNodeLauncher.test.ts，<1s。
  it('preserves only the filtered caller env and launcher identity', () => {
    vi.stubEnv('LARKSUITE_CLI_PROFILE', 'parent-profile-secret');
    vi.stubEnv('LARKSUITE_CLI_HOME', '/parent/lark-cli-home');
    vi.stubEnv('HOST_ONLY_SECRET', 'must-not-leak');

    const filteredEnv: Record<string, string | undefined> = {
      HOME: '/owner-scoped-home',
      XDG_CONFIG_HOME: '/owner-scoped-home/.config',
      PATH: '/usr/bin:/bin',
      CINDY_GHOST_ID: undefined,
    };
    mocks.fork.mockReturnValue(fakeUtilityChild());

    launchFeishuLocalNodeWithUtilityProcess(
      '/tmp/node_modules/lark-cli/bin/lark-cli.js',
      ['--version'],
      filteredEnv,
      '/owner-scoped-home',
    );

    expect(mocks.fork).toHaveBeenCalledTimes(1);
    const forkOptions = mocks.fork.mock.calls[0][2] as { env: Record<string, string> };
    expect(forkOptions.env).toMatchObject({
      HOME: '/owner-scoped-home',
      XDG_CONFIG_HOME: '/owner-scoped-home/.config',
      PATH: '/usr/bin:/bin',
      CINDY_GHOST_ID: 'cindy-feishu-local-cli',
    });
    expect(forkOptions.env).not.toHaveProperty('LARKSUITE_CLI_PROFILE');
    expect(forkOptions.env).not.toHaveProperty('LARKSUITE_CLI_HOME');
    expect(forkOptions.env).not.toHaveProperty('HOST_ONLY_SECRET');
  });
});
