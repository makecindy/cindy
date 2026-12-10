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
