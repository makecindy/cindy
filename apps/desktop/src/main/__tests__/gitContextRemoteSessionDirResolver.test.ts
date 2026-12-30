import { describe, expect, it, vi } from 'vitest';

import {
  probeRemoteGitDir,
  readSshDraftGitHead,
  resolveAuthoritativeSessionGitTarget,
  resolveReadyRemoteGitHost,
  resolveRemoteSessionGitDir,
  type RemoteGitHost,
} from '../git-context/remoteSessionDirResolver';
import { readDocumentSshDraft } from '../remote-ssh/sshConnectedPathCore';

function makeHost(stdout: string, opts?: { status?: string; reject?: boolean }) {
  const exec = opts?.reject
    ? vi.fn().mockRejectedValue(new Error('disconnected'))
    : vi.fn().mockResolvedValue({ stdout });
  return {
    host: {
      getStatus: () => opts?.status ?? 'ready',
      exec,
    } satisfies RemoteGitHost,
    exec,
  };
}

describe('probeRemoteGitDir', () => {
  it('读取远端分支并限制 probe 的执行预算', async () => {
    const { host, exec } = makeHost('branch:feature/remote\n');

    await expect(probeRemoteGitDir(host, "/srv/O'Reilly/project")).resolves.toEqual({
      kind: 'branch',
      branch: 'feature/remote',
      shortSha: null,
    });
    expect(exec).toHaveBeenCalledWith(
      expect.stringContaining("git -C '/srv/O'\\''Reilly/project'"),
      expect.objectContaining({ timeoutMs: 5_000, label: 'git context probe', maxOutputBytes: 1_024 }),
    );
  });

  it('读取 detached HEAD', async () => {
    const { host } = makeHost('detached:deadbeef\n');
    await expect(probeRemoteGitDir(host, '/srv/project')).resolves.toEqual({
      kind: 'detached',
      branch: null,
      shortSha: 'deadbeef',
    });
  });

  it('远端未连接或执行失败时降级为空', async () => {
    await expect(probeRemoteGitDir(makeHost('', { status: 'disconnected' }).host, '/repo')).resolves.toBeNull();
    await expect(probeRemoteGitDir(makeHost('', { reject: true }).host, '/repo')).resolves.toBeNull();
  });
});

describe('resolveReadyRemoteGitHost', () => {
  it('冷启动时先 hydrate/connect,再返回 ready host', async () => {
    const { host } = makeHost('branch:main\n');
    const ensureReady = vi.fn().mockResolvedValue(undefined);
    const getHost = vi.fn().mockReturnValue(host);

    await expect(resolveReadyRemoteGitHost('ssh-1', { ensureReady, getHost })).resolves.toBe(host);
    expect(ensureReady).toHaveBeenCalledWith('ssh-1');
    expect(getHost).toHaveBeenCalledWith('ssh-1');
  });

  it('连接失败时保持 Git context 静默降级为空', async () => {
    const ensureReady = vi.fn().mockRejectedValue(new Error('auth failed'));
    const getHost = vi.fn();

    await expect(resolveReadyRemoteGitHost('ssh-1', { ensureReady, getHost })).resolves.toBeNull();
    expect(getHost).not.toHaveBeenCalled();
  });

  it('ensure 成功但 host 仍未 ready 时不执行 probe', async () => {
    const { host } = makeHost('', { status: 'reconnecting' });

    await expect(
      resolveReadyRemoteGitHost('ssh-1', {
        ensureReady: vi.fn().mockResolvedValue(undefined),
        getHost: vi.fn().mockReturnValue(host),
      }),
    ).resolves.toBeNull();
  });
});

describe('readSshDraftGitHead', () => {
  const project = { remoteHostId: 'ssh-1', workingDir: '/srv/project' };

  function setup(stdout = 'branch:feature/remote\n') {
    const { host, exec } = makeHost(stdout);
    const deps = {
      findProjects: vi.fn().mockResolvedValue([project]),
      isCurrentOwner: vi.fn().mockReturnValue(true),
      getHost: vi.fn().mockReturnValue(host),
    };
    return { deps, exec };
  }

  it.each([
    ['branch:feature/remote\n', { kind: 'branch', branch: 'feature/remote', shortSha: null }],
    ['detached:deadbeef\n', { kind: 'detached', branch: null, shortSha: 'deadbeef' }],
    ['', null],
  ])('projects a fixed HEAD read for the exact saved directory (%j)', async (stdout, expected) => {
    const { deps, exec } = setup(stdout);
    await expect(readSshDraftGitHead(project, deps)).resolves.toEqual(expected);
    expect(deps.findProjects).toHaveBeenCalledExactlyOnceWith('ssh-1', '/srv/project');
    expect(exec).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("git -C '/srv/project' symbolic-ref --short HEAD"),
      expect.objectContaining({ timeoutMs: 5_000, maxOutputBytes: 1_024 }),
    );
  });

  it.each([
    { ...project, remoteHostId: 'another-host' },
    { ...project, workingDir: '/srv/project/other' },
  ])('does not connect with an unbound host or directory (%j)', async (input) => {
    const { deps, exec } = setup();
    await expect(readSshDraftGitHead(input, deps)).resolves.toBeNull();
    expect(deps.getHost).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it.each([
    { ...project, workingDir: '/srv/project/.worktrees/topic' },
    { ...project, workingDir: '/srv/sibling', projectDir: '/srv/project' },
  ])('verifies the selected project against Git metadata from the saved worktree (%j)', async (saved) => {
    const { deps, exec } = setup();
    deps.findProjects.mockResolvedValue([saved]);
    await expect(readSshDraftGitHead(project, deps)).resolves.toMatchObject({ branch: 'feature/remote' });
    const command = exec.mock.calls[0][0];
    expect(command).toContain(`'${saved.workingDir}'`);
    expect(command).toContain('rev-parse --path-format=absolute --git-common-dir');
    expect(command).toContain("-ef '/srv/project/.git'");
    expect(command).toContain('git --git-dir=');
  });

  it('drops the in-flight result after an account switch', async () => {
    const { deps, exec } = setup();
    const running = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<{ stdout: string }>();
    exec.mockImplementation(() => {
      running.resolve();
      return reply.promise;
    });
    const result = readSshDraftGitHead(project, deps);
    await running.promise;
    deps.isCurrentOwner.mockReturnValue(false);
    reply.resolve({ stdout: 'branch:previous-account\n' });
    await expect(result).resolves.toBeNull();
  });

  it('reads a restored saved project draft without prior browsing and survives host reconnection', async () => {
    let epoch = 1;
    let status = 'ready';
    let docAlive = true;
    const document = { source: 'local' as const, current: () => docAlive };
    const exec = vi.fn().mockResolvedValue({ stdout: 'branch:restored\n' });
    const host: RemoteGitHost = { getStatus: () => status, exec };
    const ports = {
      isCurrentOwner: () => true,
      findProjects: vi.fn(async (_hostId: string, dir: string) =>
        dir === '/srv/project' ? [project] : []),
      getHost: (id: string) => (id === 'ssh-1' ? host : null),
      captureReady: async () => {
        const captured = epoch;
        return () => {
          if (epoch !== captured) throw new Error('reconnected');
        };
      },
    };

    await expect(readDocumentSshDraft(document, project, () => true, ports)).resolves.toEqual({
      kind: 'branch',
      branch: 'restored',
      shortSha: null,
    });
    await expect(
      readDocumentSshDraft(document, { remoteHostId: 'ssh-1', workingDir: '/srv/unsaved' }, () => true, ports),
    ).resolves.toBeNull();
    expect(exec).toHaveBeenCalledTimes(1);

    status = 'disconnected';
    epoch = 2;
    await expect(readDocumentSshDraft(document, project, () => true, ports)).resolves.toBeNull();
    status = 'ready';
    exec.mockResolvedValueOnce({ stdout: 'branch:reconnected\n' });
    await expect(readDocumentSshDraft(document, project, () => true, ports)).resolves.toEqual({
      kind: 'branch',
      branch: 'reconnected',
      shortSha: null,
    });

    docAlive = false;
    await expect(readDocumentSshDraft(document, project, () => true, ports)).resolves.toBeNull();
  });
});

describe('resolveRemoteSessionGitDir', () => {
  it('telemetry 路径超时后继续检查 worktree 和 workingDir', async () => {
    const { host, exec } = makeHost('branch:main\n');
    exec.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ stdout: '', exitCode: 0 });

    await expect(resolveRemoteSessionGitDir({
      telemetryPath: '/stale',
      fallbackWorktreePath: '/worktree',
      fallbackWorkingDir: '/repo',
      host,
    })).resolves.toEqual({
      workdir: '/repo',
      head: { kind: 'branch', branch: 'main', shortSha: null },
      source: 'workingDir',
    });
    expect(exec).toHaveBeenCalledTimes(3);
  });

  it('按 worktree → workingDir 顺序尝试远端路径，并保留 workingDir 低可信来源', async () => {
    const exec = vi
      .fn()
      .mockResolvedValueOnce({ stdout: '' })
      .mockResolvedValueOnce({ stdout: 'branch:main\n' });
    const host: RemoteGitHost = { getStatus: () => 'ready', exec };

    await expect(
      resolveRemoteSessionGitDir({
        telemetryPath: null,
        fallbackWorktreePath: '/remote/worktree',
        fallbackWorkingDir: '/remote/repo',
        host,
      }),
    ).resolves.toEqual({
      workdir: '/remote/repo',
      head: { kind: 'branch', branch: 'main', shortSha: null },
      source: 'workingDir',
    });
  });

  it('命中远端 worktree 时保留 remote 可信来源', async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: 'branch:feature/remote\n' });
    const host: RemoteGitHost = { getStatus: () => 'ready', exec };

    await expect(
      resolveRemoteSessionGitDir({
        telemetryPath: null,
        fallbackWorktreePath: '/remote/worktree',
        fallbackWorkingDir: '/remote/repo',
        host,
      }),
    ).resolves.toEqual({
      workdir: '/remote/worktree',
      head: { kind: 'branch', branch: 'feature/remote', shortSha: null },
      source: 'remote',
    });
  });

  it('优先尝试最新 telemetry 路径', async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: 'branch:telemetry\n' });
    const host: RemoteGitHost = { getStatus: () => 'ready', exec };

    await expect(
      resolveRemoteSessionGitDir({
        telemetryPath: '/remote/telemetry',
        fallbackWorktreePath: '/remote/worktree',
        fallbackWorkingDir: '/remote/repo',
        host,
      }),
    ).resolves.toMatchObject({ workdir: '/remote/telemetry', source: 'remote' });
    expect(exec).toHaveBeenCalledTimes(1);
  });
});

describe('resolveAuthoritativeSessionGitTarget', () => {
  it('直连 SSH 只使用 main 记录的 host 与远端路径', () => {
    expect(
      resolveAuthoritativeSessionGitTarget({
        stored: {
          workingDir: '/stored/repo',
          worktreePath: '/stored/worktree',
          remoteHostId: 'ssh-1',
        },
        requestedRemoteHostId: 'ssh-1',
        isDeviceLink: false,
        liveLocalWorktreePath: '/local/ignored',
      }),
    ).toEqual({
      workingDir: '/stored/repo',
      worktreePath: '/stored/worktree',
      remoteHostId: 'ssh-1',
    });
  });

  it('直连 renderer 不能把 session 切到另一台 SSH host', () => {
    expect(
      resolveAuthoritativeSessionGitTarget({
        stored: {
          workingDir: '/stored/repo',
          worktreePath: '/stored/worktree',
          remoteHostId: 'ssh-1',
        },
        requestedRemoteHostId: 'ssh-forged',
        isDeviceLink: false,
        liveLocalWorktreePath: null,
      }),
    ).toBeNull();
  });

  it('device-link 忽略控制端投影并按被控端 session 选择 live 本地 worktree', () => {
    expect(
      resolveAuthoritativeSessionGitTarget({
        stored: {
          workingDir: '/controlled/repo',
          worktreePath: '/stale/deleted-worktree',
          remoteHostId: null,
        },
        requestedRemoteHostId: 'ssh-forged',
        isDeviceLink: true,
        liveLocalWorktreePath: '/controlled/live-worktree',
      }),
    ).toEqual({
      workingDir: '/controlled/repo',
      worktreePath: '/controlled/live-worktree',
      remoteHostId: null,
    });
  });
});
