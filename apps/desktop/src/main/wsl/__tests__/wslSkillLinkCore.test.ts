import { describe, expect, it, vi } from 'vitest';

import type { WslExecOpts, WslExecResult, WslExecTransport } from '../wslExecTransportCore.js';
import {
  computeWslSkillRelativeTarget,
  createWslSkillSymlink,
  rollbackWslSkillSymlink,
  verifyWslSkillSymlink,
} from '../wslSkillLinkCore.js';

function createMockTransport(
  handler: (argv: readonly string[], opts?: WslExecOpts) => Promise<WslExecResult>,
): WslExecTransport {
  return {
    distro: 'Ubuntu',
    execArgv: vi.fn(handler),
    exec: vi.fn(),
    execStream: vi.fn(),
  };
}

describe('wslSkillLinkCore', () => {
  it('computes POSIX relative symlink target for WSL skills', () => {
    const resolved = computeWslSkillRelativeTarget(
      '\\\\wsl.localhost\\Ubuntu\\home\\pc\\luna-health\\.claude\\skills\\grill-me',
      '\\\\wsl.localhost\\Ubuntu\\home\\pc\\luna-health\\.agents\\skills\\grill-me',
    );
    expect(resolved).toEqual({
      distro: 'Ubuntu',
      linkParentPosix: '/home/pc/luna-health/.claude/skills',
      linkBasename: 'grill-me',
      targetPosix: '/home/pc/luna-health/.agents/skills/grill-me',
      relativeTarget: '../../.agents/skills/grill-me',
    });
  });

  it('rejects cross-distro or out-of-root paths without calling transport', async () => {
    const getTransport = vi.fn();

    const crossDistro = await createWslSkillSymlink({
      rootUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo',
      linkUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo\\.claude\\skills\\a',
      targetUnc: '\\\\wsl.localhost\\Debian\\home\\pc\\repo\\.agents\\skills\\a',
      getTransport,
    });
    expect(crossDistro).toMatchObject({ ok: false, code: 'WSL_SKILL_LINK_BOUNDARY' });

    const escaped = await createWslSkillSymlink({
      rootUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo',
      linkUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo\\.claude\\skills\\a',
      targetUnc: '\\\\wsl.localhost\\Ubuntu\\etc\\passwd',
      getTransport,
    });
    expect(escaped).toMatchObject({ ok: false, code: 'WSL_SKILL_LINK_BOUNDARY' });
    expect(getTransport).not.toHaveBeenCalled();
  });

  it('stages symlink before publish and never directly unlinks linkViaFd on create mismatch', async () => {
    const receivedArgv: Array<readonly string[]> = [];
    const transport = createMockTransport(async (argv) => {
      receivedArgv.push(argv);
      return {
        stdout: '{"ok":true,"dev":"2080","ino":"123456","readlinkTarget":"../../.agents/skills/grill-me"}\n',
        stderr: '',
        exitCode: 0,
        signal: null,
        timedOut: false,
        aborted: false,
      };
    });

    const result = await createWslSkillSymlink({
      rootUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\luna-health',
      linkUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\luna-health\\.claude\\skills\\grill-me',
      targetUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\luna-health\\.agents\\skills\\grill-me',
      getTransport: async () => transport,
    });

    expect(result).toEqual({
      ok: true,
      dev: '2080',
      ino: '123456',
      readlinkTarget: '../../.agents/skills/grill-me',
      relativeTarget: '../../.agents/skills/grill-me',
    });
    expect(receivedArgv).toHaveLength(1);
    const argv = receivedArgv[0]!;
    expect(argv.slice(0, 2)).toEqual(['/bin/sh', '-c']);
    expect(argv[2]).not.toContain('luna-health');
    const createScript = argv[4] ?? '';
    expect(createScript).toContain('fs.linkSync(stageViaFd, linkViaFd)');
    expect(createScript).not.toContain('unlinkSync(linkViaFd)');
    expect(argv.slice(5)).toEqual([
      '/home/pc/luna-health',
      '/home/pc/luna-health/.claude/skills',
      'grill-me',
      '/home/pc/luna-health/.agents/skills/grill-me',
      '../../.agents/skills/grill-me',
    ]);
  });

  it('rejects uncertain inode zero response from create script', async () => {
    const transport = createMockTransport(async () => ({
      stdout: '{"ok":true,"dev":"2080","ino":"0","readlinkTarget":"../../.agents/skills/grill-me"}\n',
      stderr: '',
      exitCode: 0,
      signal: null,
      timedOut: false,
      aborted: false,
    }));
    const result = await createWslSkillSymlink({
      rootUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo',
      linkUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo\\.claude\\skills\\x',
      targetUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo\\.agents\\skills\\x',
      getTransport: async () => transport,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('WSL_SKILL_LINK_FAILED');
  });

  it('maps denied, boundary, and unavailable Linux responses to structured codes', async () => {
    const deniedTransport = createMockTransport(async () => ({
      stdout: '{"ok":false,"kind":"denied","errnoCode":"EROFS","message":"read-only file system"}\n',
      stderr: '',
      exitCode: 0,
      signal: null,
      timedOut: false,
      aborted: false,
    }));
    const denied = await createWslSkillSymlink({
      rootUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo',
      linkUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo\\.claude\\skills\\x',
      targetUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo\\.agents\\skills\\x',
      getTransport: async () => deniedTransport,
    });
    expect(denied).toEqual({
      ok: false,
      code: 'WSL_SKILL_LINK_DENIED',
      errnoCode: 'EROFS',
      message: 'read-only file system',
    });

    const unavailable = await createWslSkillSymlink({
      rootUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo',
      linkUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo\\.claude\\skills\\x',
      targetUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo\\.agents\\skills\\x',
      getTransport: async () => null,
    });
    expect(unavailable.ok).toBe(false);
    if (!unavailable.ok) expect(unavailable.code).toBe('WSL_SKILL_LINK_UNAVAILABLE');
  });

  it('verifies and rolls back via quarantine-then-verify without unprotected check-then-unlink', async () => {
    const receivedModes: string[] = [];
    let capturedScript = '';
    const transport = createMockTransport(async (argv) => {
      capturedScript = argv[4] ?? '';
      const mode = argv[5] ?? '';
      receivedModes.push(mode);
      if (mode === 'verify') {
        return {
          stdout: '{"ok":true,"status":"matched","matched":true,"removed":false}\n',
          stderr: '',
          exitCode: 0,
          signal: null,
          timedOut: false,
          aborted: false,
        };
      }
      return {
        stdout: '{"ok":true,"status":"removed","matched":true,"removed":true}\n',
        stderr: '',
        exitCode: 0,
        signal: null,
        timedOut: false,
        aborted: false,
      };
    });

    const verified = await verifyWslSkillSymlink({
      rootUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\测试 项目',
      linkUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\测试 项目\\.claude\\skills\\grill-me',
      expectedDev: '2080',
      expectedIno: '999',
      expectedReadlink: '../../.agents/skills/grill-me',
      getTransport: async () => transport,
    });
    expect(verified).toBe(true);

    const rolledBack = await rollbackWslSkillSymlink({
      rootUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\测试 项目',
      linkUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\测试 项目\\.claude\\skills\\grill-me',
      expectedDev: '2080',
      expectedIno: '999',
      expectedReadlink: '../../.agents/skills/grill-me',
      getTransport: async () => transport,
    });
    expect(rolledBack).toEqual({
      ok: true,
      status: 'removed',
      removed: true,
      restored: undefined,
      quarantinePath: undefined,
      quarantineUnc: undefined,
      message: undefined,
    });
    expect(receivedModes).toEqual(['verify', 'rollback']);
    expect(capturedScript).toContain('fs.renameSync(linkViaFd, quarantineViaFd)');
    expect(capturedScript).toContain('fs.unlinkSync(quarantineViaFd)');
    expect(capturedScript).not.toContain('unlinkSync(linkViaFd)');
    expect(capturedScript).not.toContain('renameSync(quarantineViaFd, linkViaFd)');
    expect(capturedScript).toContain('renameat2');
    expect(capturedScript).toContain('quarantinePath');
  });

  it('reports replaced foreign entries and rejects uncertain identity or boundary escapes without calling transport', async () => {
    const getTransport = vi.fn();

    const unsafeZeroIno = await rollbackWslSkillSymlink({
      rootUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo',
      linkUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo\\.claude\\skills\\grill-me',
      expectedDev: '2080',
      expectedIno: '0',
      expectedReadlink: '../../.agents/skills/grill-me',
      getTransport,
    });
    expect(unsafeZeroIno).toMatchObject({ ok: false, status: 'unsafe', removed: false });

    const unsafeAbsTarget = await rollbackWslSkillSymlink({
      rootUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo',
      linkUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo\\.claude\\skills\\grill-me',
      expectedDev: '2080',
      expectedIno: '999',
      expectedReadlink: '/etc/passwd',
      getTransport,
    });
    expect(unsafeAbsTarget).toMatchObject({ ok: false, status: 'unsafe', removed: false });

    const escaped = await rollbackWslSkillSymlink({
      rootUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo',
      linkUnc: '\\\\wsl.localhost\\Ubuntu\\etc\\evil',
      expectedDev: '2080',
      expectedIno: '999',
      expectedReadlink: '../../.agents/skills/grill-me',
      getTransport,
    });
    expect(escaped).toMatchObject({ ok: false, status: 'boundary', removed: false });
    expect(getTransport).not.toHaveBeenCalled();

    const replacedTransport = createMockTransport(async () => ({
      stdout:
        '{"ok":false,"status":"replaced","matched":false,"removed":false,"restored":true,"message":"Concurrent replacement detected during rollback; foreign entry restored and preserved"}\n',
      stderr: '',
      exitCode: 0,
      signal: null,
      timedOut: false,
      aborted: false,
    }));
    const replaced = await rollbackWslSkillSymlink({
      rootUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo',
      linkUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo\\.claude\\skills\\grill-me',
      expectedDev: '2080',
      expectedIno: '999',
      expectedReadlink: '../../.agents/skills/grill-me',
      getTransport: async () => replacedTransport,
    });
    expect(replaced).toEqual({
      ok: false,
      status: 'replaced',
      removed: false,
      restored: true,
      quarantinePath: undefined,
      quarantineUnc: undefined,
      message: 'Concurrent replacement detected during rollback; foreign entry restored and preserved',
    });

    const quarantinedTransport = createMockTransport(async () => ({
      stdout:
        '{"ok":false,"status":"replaced","matched":false,"removed":false,"restored":false,"quarantinePath":"/home/pc/测试 项目/.claude/skills/.cindy-skill-rb-42-abcd1234","message":"Concurrent replacement detected during rollback; foreign entry preserved at quarantine path: /home/pc/测试 项目/.claude/skills/.cindy-skill-rb-42-abcd1234"}\n',
      stderr: '',
      exitCode: 0,
      signal: null,
      timedOut: false,
      aborted: false,
    }));
    const quarantinedLocalhost = await rollbackWslSkillSymlink({
      rootUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\测试 项目',
      linkUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\测试 项目\\.claude\\skills\\grill-me',
      expectedDev: '2080',
      expectedIno: '999',
      expectedReadlink: '../../.agents/skills/grill-me',
      getTransport: async () => quarantinedTransport,
    });
    expect(quarantinedLocalhost).toEqual({
      ok: false,
      status: 'replaced',
      removed: false,
      restored: false,
      quarantinePath: '/home/pc/测试 项目/.claude/skills/.cindy-skill-rb-42-abcd1234',
      quarantineUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\测试 项目\\.claude\\skills\\.cindy-skill-rb-42-abcd1234',
      message:
        'Concurrent replacement detected during rollback; foreign entry preserved at quarantine path: /home/pc/测试 项目/.claude/skills/.cindy-skill-rb-42-abcd1234',
    });

    const quarantinedLegacyHost = await rollbackWslSkillSymlink({
      rootUnc: '\\\\wsl$\\Ubuntu\\home\\pc\\测试 项目',
      linkUnc: '\\\\wsl$\\Ubuntu\\home\\pc\\测试 项目\\.claude\\skills\\grill-me',
      expectedDev: '2080',
      expectedIno: '999',
      expectedReadlink: '../../.agents/skills/grill-me',
      getTransport: async () => quarantinedTransport,
    });
    expect(quarantinedLegacyHost.quarantineUnc).toBe(
      '\\\\wsl$\\Ubuntu\\home\\pc\\测试 项目\\.claude\\skills\\.cindy-skill-rb-42-abcd1234',
    );
  });
});
