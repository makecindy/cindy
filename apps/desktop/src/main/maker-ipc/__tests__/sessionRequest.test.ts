import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';

import { readCreateSessionOpts, withCreateSessionStderr } from '../sessionRequest';

describe('session IPC request parsing', () => {
  it.each(['cindy-library:/outside', '  cindy-library:/outside  '])(
    'rejects external Host-owned slots: %s', (dir) => {
      expect(() => readCreateSessionOpts({
        agentKind: 'codex', model: 'gpt-5.4', workingDir: '/workspace', extraDirs: [dir],
      })).toThrow('[INVALID_PARAMS]');
    },
  );
  it('reads create-session required fields and preserves opaque options', () => {
    const opts = readCreateSessionOpts({
      agentKind: 'codex',
      workingDir: 'C:\\repo',
      model: 'gpt-5.4',
      workspaceKind: 'dialogue',
      extraDirs: ['D:\\refs'],
      vendorOptions: { source: 'draft' },
    });

    expect(opts).toMatchObject({
      agentKind: 'codex',
      workingDir: 'C:\\repo',
      model: 'gpt-5.4',
      workspaceKind: 'dialogue',
      extraDirs: ['D:\\refs'],
      vendorOptions: { source: 'draft' },
    });
  });

  // model-groups/sessionStart.ts: the mode token is handed over only inside main. A renderer or another device
  // passing one could settle someone else's pick on its own task. Minimal input: an IPC body carrying the field.
  it('drops a model group token supplied by the caller', () => {
    const opts = readCreateSessionOpts({ agentKind: 'codex', model: 'gpt-5.4', workingDir: '/workspace', modelGroupStart: 'tok' });
    expect('modelGroupStart' in opts).toBe(false);
  });

  it('rejects invalid create-session required fields before Maker side effects', () => {
    expect(() => readCreateSessionOpts(null)).toThrow('[INVALID_PARAMS]');
    expect(() =>
      readCreateSessionOpts({
        agentKind: 'cc',
        workingDir: 'C:\\repo',
        model: 'gpt-5.4',
      }),
    ).toThrow('[INVALID_PARAMS]');
    expect(() =>
      readCreateSessionOpts({
        agentKind: 'codex',
        workingDir: '',
        model: 'gpt-5.4',
      }),
    ).toThrow('[INVALID_PARAMS]');
    expect(() =>
      readCreateSessionOpts({
        agentKind: 'codex',
        workingDir: 'C:\\repo',
        model: '',
      }),
    ).toThrow('[INVALID_PARAMS]');
    expect(() =>
      readCreateSessionOpts({
        agentKind: 'codex',
        workingDir: 'C:\\repo',
        model: 'gpt-5.4',
        workspaceKind: 'scratch',
      }),
    ).toThrow('[INVALID_PARAMS]');
  });

  it('allocates a controlled-side cwd for folderless dialogue sessions when wired by the host', () => {
    const allocateDialogueWorkspace = vi.fn((sessionId: string, nowMs: number) =>
      `/userData/dialogues/${nowMs}/${sessionId}`,
    );

    const opts = readCreateSessionOpts({
      agentKind: 'codex',
      workspaceKind: 'dialogue',
      model: 'gpt-5.4',
    }, {
      allocateDialogueWorkspace,
      createSessionId: () => 'generated-session-id',
      now: () => 1710000000000,
    });

    expect(allocateDialogueWorkspace).toHaveBeenCalledWith(
      'generated-session-id',
      1710000000000,
    );
    expect(opts).toMatchObject({
      id: 'generated-session-id',
      agentKind: 'codex',
      workspaceKind: 'dialogue',
      workingDir: '/userData/dialogues/1710000000000/generated-session-id',
      model: 'gpt-5.4',
    });
  });

  it('accepts a caller-supplied safe basename id for a dialogue workspace', () => {
    const allocateDialogueWorkspace = vi.fn((sessionId: string) => `/userData/dialogues/d/${sessionId}`);
    const opts = readCreateSessionOpts({
      agentKind: 'codex',
      workspaceKind: 'dialogue',
      model: 'gpt-5.4',
      id: 'caller-supplied-id',
    }, { allocateDialogueWorkspace, createSessionId: () => 'unused', now: () => 1710000000000 });
    expect(allocateDialogueWorkspace).toHaveBeenCalledWith('caller-supplied-id', 1710000000000);
    expect(opts.id).toBe('caller-supplied-id');
  });

  it('rejects path-traversal / separator ids for dialogue workspaces (no escaping the dialogue root)', () => {
    const allocateDialogueWorkspace = vi.fn(() => '/dialogue');
    for (const id of ['../../etc/passwd', '..', 'a/b', 'a\\b', '.', 'foo/../bar']) {
      expect(() =>
        readCreateSessionOpts({
          agentKind: 'codex',
          workspaceKind: 'dialogue',
          model: 'gpt-5.4',
          id,
        }, { allocateDialogueWorkspace, createSessionId: () => 'unused' }),
      ).toThrow('[INVALID_PARAMS]');
    }
    expect(allocateDialogueWorkspace).not.toHaveBeenCalled();
  });

  it('rejects path-traversal ids for project sessions with an explicit workingDir (codex review)', () => {
    // 项目会话此前直接用 body.id 未校验;device-link 传 `../../..` 会经下游 path.join
    // 逃出 runtimeDir(如 Pi perm-<id>.json)覆盖任意文件。边界统一按安全单段值拒绝。
    for (const id of ['../../../../tmp/x', '..', 'a/b', 'a\\b', '.', 'foo/../bar']) {
      expect(() =>
        readCreateSessionOpts({
          agentKind: 'pi',
          workspaceKind: 'project',
          model: 'claude-sonnet-4-6',
          workingDir: '/repo',
          id,
        }),
      ).toThrow('[INVALID_PARAMS]');
    }
  });

  it('accepts a safe cuid-style id for a project session', () => {
    const opts = readCreateSessionOpts({
      agentKind: 'pi',
      workspaceKind: 'project',
      model: 'claude-sonnet-4-6',
      workingDir: '/repo',
      id: 'clh1a2b3c0000abcd1234wxyz',
    });
    expect(opts.id).toBe('clh1a2b3c0000abcd1234wxyz');
  });

  it('still rejects project sessions without an explicit workingDir', () => {
    expect(() =>
      readCreateSessionOpts({
        agentKind: 'codex',
        workspaceKind: 'project',
        model: 'gpt-5.4',
      }, {
        allocateDialogueWorkspace: () => '/dialogue',
        createSessionId: () => 'generated-session-id',
      }),
    ).toThrow('[INVALID_PARAMS]');
  });

  it('does not allocate a dialogue cwd before base fields are valid', () => {
    const allocateDialogueWorkspace = vi.fn(() => '/dialogue');

    expect(() =>
      readCreateSessionOpts({
        agentKind: 'codex',
        workspaceKind: 'dialogue',
        model: '',
      }, {
        allocateDialogueWorkspace,
        createSessionId: () => 'generated-session-id',
      }),
    ).toThrow('[INVALID_PARAMS]');
    expect(allocateDialogueWorkspace).not.toHaveBeenCalled();
  });

  // Plugin ACP engines (docs/plans/acp-plugin-bridge.md): a task names its harness. It runs here,
  // on another computer of the same account, or on a direct provider share; never in an SSH
  // workspace or on an invalid peer target.
  it.each([
    { name: 'without a harness id', body: {}, error: 'providerId acp-plugin' },
    { name: 'with a catalog provider', body: { providerId: 'anthropic' }, error: 'providerId acp-plugin' },
    { name: 'on an SSH host', body: { providerId: 'acp-plugin:dsh-acp:dsh', remoteHostId: 'box' }, error: 'SSH workspaces' },
    { name: 'on a shared-task peer', body: { providerId: 'acp-plugin:dsh-acp:dsh', agentDeviceId: sharedTaskHostPeer('s1', 'dev-1') }, error: 'agentDeviceId must be a device id' },
  ])('rejects a plugin engine task $name', ({ body, error }) => {
    expect(() => readCreateSessionOpts({ agentKind: 'acp', model: 'default', workingDir: '/workspace', ...body })).toThrow(error);
  });

  it.each(['device-1', 'share:6f1c'])('accepts a plugin engine task whose agent runs on %s', (agentDeviceId) => {
    expect(readCreateSessionOpts({
      agentKind: 'acp', model: 'default', workingDir: '/workspace', providerId: 'acp-plugin:dsh-acp:dsh', agentDeviceId,
    })).toMatchObject({ agentKind: 'acp', providerId: 'acp-plugin:dsh-acp:dsh', agentDeviceId });
  });

  it('accepts a local plugin engine task that names its harness', () => {
    expect(readCreateSessionOpts({
      agentKind: 'acp', model: 'deepseek-v4-pro', workingDir: '/workspace', providerId: 'acp-plugin:dsh-acp:dsh',
    })).toMatchObject({ agentKind: 'acp', providerId: 'acp-plugin:dsh-acp:dsh', model: 'deepseek-v4-pro' });
  });

  it('adds a default stderr logger without replacing caller-provided hook', () => {
    const warn = vi.fn();
    const opts = withCreateSessionStderr(
      readCreateSessionOpts({
        agentKind: 'claude-code',
        workingDir: 'C:\\repo',
        model: 'claude-sonnet-4-6',
      }),
      warn,
    );

    (opts.vendorOptions?.onStderrLine as (line: string) => void)(' failed ');
    (opts.vendorOptions?.onStderrLine as (line: string) => void)('   ');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('claude-code', ' failed ');

    const customHook = vi.fn();
    const withCustomHook = withCreateSessionStderr(
      readCreateSessionOpts({
        agentKind: 'codex',
        workingDir: 'C:\\repo',
        model: 'gpt-5.4',
        vendorOptions: { onStderrLine: customHook },
      }),
      warn,
    );

    expect(withCustomHook.vendorOptions?.onStderrLine).toBe(customHook);
  });

  // 回归测试：本机建任务传入 ~/ 路径时按注入 homeDir 展开，SSH 任务保留原始 ~ 交给远端解析。
  it('expands leading tilde workingDir for local sessions and preserves it for SSH sessions', () => {
    const localOpts = readCreateSessionOpts(
      {
        agentKind: 'codex',
        model: 'gpt-5.4',
        workingDir: '~/.dotfiles',
      },
      { homeDir: '/Users/alice' },
    );
    expect(localOpts.workingDir).toBe(path.resolve('/Users/alice', '.dotfiles'));

    const sshOpts = readCreateSessionOpts(
      {
        agentKind: 'codex',
        model: 'gpt-5.4',
        workingDir: '~/.dotfiles',
        remoteHostId: 'ssh-box',
      },
      { homeDir: '/Users/alice' },
    );
    expect(sshOpts.workingDir).toBe('~/.dotfiles');
  });
});
