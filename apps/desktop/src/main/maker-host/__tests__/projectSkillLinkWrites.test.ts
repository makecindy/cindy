import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { captureProjectRoot, type ProjectRootIdentity } from '@cindy/maker-core/at-resources';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { projectSkillLinkWrites } from '../projectSkillLinkWrites.js';
import {
  setWslNativeFsEnabledOverride,
  WSL_NATIVE_FS_ENV_KEY,
} from '../../wsl/wslFileOpsCore.js';
import type { ParsedWslPath } from '../../wsl/wslPathCore.js';
import type {
  WslSkillLinkResult,
  WslSkillRollbackResult,
} from '../../wsl/wslSkillLinkCore.js';

const FAKE_WSL_ROOT: ParsedWslPath = {
  distro: 'Ubuntu',
  posixPath: '/home/pc/luna-health',
  uncPrefix: '\\\\wsl.localhost\\Ubuntu',
  host: 'wsl.localhost',
};

describe('projectSkillLinkWrites WSL branch', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    setWslNativeFsEnabledOverride(null);
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function createFixtureRoot(): Promise<{ root: ProjectRootIdentity; dir: string }> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-wsl-skill-writes-'));
    tempDirs.push(dir);
    await mkdir(path.join(dir, '.agents', 'skills', 'grill-me'), { recursive: true });
    await mkdir(path.join(dir, '.claude', 'skills'), { recursive: true });
    const root = await captureProjectRoot(dir);
    return { root, dir };
  }

  it('returns controlled warning on WSL_SKILL_LINK_UNAVAILABLE and WSL_SKILL_LINK_DENIED', async () => {
    const { root, dir } = await createFixtureRoot();
    const check = vi.fn();
    const assertSource = vi.fn();
    const createWslSymlink = vi.fn<
      (input: { rootUnc: string; linkUnc: string; targetUnc: string }) => Promise<WslSkillLinkResult>
    >(async () => ({
      ok: false,
      code: 'WSL_SKILL_LINK_UNAVAILABLE',
      message: 'WSL1_UNSUPPORTED',
    }));

    const writes = await projectSkillLinkWrites(root, check, {
      platform: 'win32',
      env: {},
      parseWslRoot: () => FAKE_WSL_ROOT,
      createWslSymlink,
    });
    const linkPath = path.join(dir, '.claude', 'skills', 'grill-me');
    const sourcePath = path.join(dir, '.agents', 'skills', 'grill-me');

    const warning = await writes.create(linkPath, sourcePath, assertSource);
    expect(warning).toBe('WSL1_UNSUPPORTED');
    expect(createWslSymlink).toHaveBeenCalledWith({
      rootUnc: root.canonical,
      linkUnc: linkPath,
      targetUnc: sourcePath,
    });
    expect(assertSource).toHaveBeenCalledTimes(2);
    expect(await readdir(path.join(dir, '.claude', 'skills'))).toEqual([]);
  });

  it('throws boundary error when WSL symlink helper detects root escape or parent drift', async () => {
    const { root, dir } = await createFixtureRoot();
    const writes = await projectSkillLinkWrites(root, vi.fn(), {
      platform: 'win32',
      env: {},
      parseWslRoot: () => FAKE_WSL_ROOT,
      createWslSymlink: async () => ({
        ok: false,
        code: 'WSL_SKILL_LINK_BOUNDARY',
        message: 'Skill link parent escapes project root',
      }),
    });

    await expect(
      writes.create(
        path.join(dir, '.claude', 'skills', 'grill-me'),
        path.join(dir, '.agents', 'skills', 'grill-me'),
        vi.fn(),
      ),
    ).rejects.toThrow(/Project skill directory changed/);
  });

  it('verifies created WSL relative symlink on Linux side, rolls back on revocation, and reports unsafe rollback', async () => {
    const { root, dir } = await createFixtureRoot();
    const linkPath = path.join(dir, '.claude', 'skills', 'grill-me');
    const sourcePath = path.join(dir, '.agents', 'skills', 'grill-me');

    const createWslSymlink = vi.fn<
      (input: { rootUnc: string; linkUnc: string; targetUnc: string }) => Promise<WslSkillLinkResult>
    >(async () => ({
      ok: true,
      dev: '2080',
      ino: '987654',
      readlinkTarget: '../../.agents/skills/grill-me',
      relativeTarget: '../../.agents/skills/grill-me',
    }));
    const verifyWslSymlink = vi.fn(async () => true);
    const rollbackWslSymlink = vi.fn<
      (input: {
        rootUnc: string;
        linkUnc: string;
        expectedDev: string;
        expectedIno: string;
        expectedReadlink: string;
      }) => Promise<WslSkillRollbackResult>
    >(async () => ({ ok: true, status: 'removed', removed: true }));
    const onRollbackUnsafe = vi.fn();

    const writes = await projectSkillLinkWrites(root, vi.fn(), {
      platform: 'win32',
      env: {},
      parseWslRoot: () => FAKE_WSL_ROOT,
      createWslSymlink,
      verifyWslSymlink,
      rollbackWslSymlink,
      onRollbackUnsafe,
    });

    const okWarning = await writes.create(linkPath, sourcePath, vi.fn());
    expect(okWarning).toBeUndefined();
    expect(verifyWslSymlink).toHaveBeenCalledWith({
      rootUnc: root.canonical,
      linkUnc: linkPath,
      expectedDev: '2080',
      expectedIno: '987654',
      expectedReadlink: '../../.agents/skills/grill-me',
    });
    expect(rollbackWslSymlink).not.toHaveBeenCalled();

    let calls = 0;
    await expect(
      writes.create(linkPath, sourcePath, () => {
        calls += 1;
        if (calls === 2) throw new Error('owner revoked');
      }),
    ).rejects.toThrow(/owner revoked/);
    expect(rollbackWslSymlink).toHaveBeenCalledTimes(1);
    expect(onRollbackUnsafe).not.toHaveBeenCalled();

    rollbackWslSymlink.mockResolvedValueOnce({
      ok: false,
      status: 'replaced',
      removed: false,
      restored: false,
      quarantinePath: '/home/pc/luna-health/.claude/skills/.cindy-skill-rb-1-abcd',
      quarantineUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\luna-health\\.claude\\skills\\.cindy-skill-rb-1-abcd',
      message: 'foreign entry preserved at quarantine path',
    });
    calls = 0;
    await expect(
      writes.create(linkPath, sourcePath, () => {
        calls += 1;
        if (calls === 2) throw new Error('owner revoked again');
      }),
    ).rejects.toThrow(/owner revoked again/);
    expect(onRollbackUnsafe).toHaveBeenCalledWith({
      ok: false,
      status: 'replaced',
      removed: false,
      restored: false,
      quarantinePath: '/home/pc/luna-health/.claude/skills/.cindy-skill-rb-1-abcd',
      quarantineUnc: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\luna-health\\.claude\\skills\\.cindy-skill-rb-1-abcd',
      message: 'foreign entry preserved at quarantine path',
    });
  });

  it('respects CINDY_WSL_NATIVE_FS=0 and runtime override toggles while completing in-flight WSL cleanup', async () => {
    const { root, dir } = await createFixtureRoot();
    await mkdir(path.join(dir, '.agents', 'skills', 'second-skill'), { recursive: true });
    const linkPath1 = path.join(dir, '.claude', 'skills', 'grill-me');
    const sourcePath1 = path.join(dir, '.agents', 'skills', 'grill-me');
    const linkPath2 = path.join(dir, '.claude', 'skills', 'second-skill');
    const sourcePath2 = path.join(dir, '.agents', 'skills', 'second-skill');

    const createWslDisabled = vi.fn();
    const writesDisabledByEnv = await projectSkillLinkWrites(root, vi.fn(), {
      platform: 'win32',
      env: { [WSL_NATIVE_FS_ENV_KEY]: '0' },
      parseWslRoot: () => FAKE_WSL_ROOT,
      createWslSymlink: createWslDisabled,
    });
    await writesDisabledByEnv.create(
      linkPath1,
      process.platform === 'win32' ? sourcePath1 : path.relative(path.dirname(linkPath1), sourcePath1),
      vi.fn(),
    );
    expect(createWslDisabled).not.toHaveBeenCalled();
    await rm(linkPath1, { force: true });

    const createWslToggle = vi.fn<
      (input: { rootUnc: string; linkUnc: string; targetUnc: string }) => Promise<WslSkillLinkResult>
    >(async () => ({
      ok: true,
      dev: '2080',
      ino: '111222',
      readlinkTarget: '../../.agents/skills/grill-me',
      relativeTarget: '../../.agents/skills/grill-me',
    }));
    const verifyWslToggle = vi.fn(async () => true);
    const rollbackWslToggle = vi.fn<
      (input: {
        rootUnc: string;
        linkUnc: string;
        expectedDev: string;
        expectedIno: string;
        expectedReadlink: string;
      }) => Promise<WslSkillRollbackResult>
    >(async () => ({ ok: true, status: 'removed', removed: true }));

    const writesToggle = await projectSkillLinkWrites(root, vi.fn(), {
      platform: 'win32',
      env: { [WSL_NATIVE_FS_ENV_KEY]: '1' },
      parseWslRoot: () => FAKE_WSL_ROOT,
      createWslSymlink: createWslToggle,
      verifyWslSymlink: verifyWslToggle,
      rollbackWslSymlink: rollbackWslToggle,
    });

    let revokeCalls = 0;
    await expect(
      writesToggle.create(linkPath1, sourcePath1, () => {
        revokeCalls += 1;
        if (revokeCalls === 2) {
          setWslNativeFsEnabledOverride(false);
          throw new Error('revoked mid-flight while disabling override');
        }
      }),
    ).rejects.toThrow(/revoked mid-flight/);
    expect(createWslToggle).toHaveBeenCalledTimes(1);
    expect(verifyWslToggle).toHaveBeenCalledTimes(1);
    expect(rollbackWslToggle).toHaveBeenCalledTimes(1);

    await writesToggle.create(
      linkPath2,
      process.platform === 'win32' ? sourcePath2 : path.relative(path.dirname(linkPath2), sourcePath2),
      vi.fn(),
    );
    expect(createWslToggle).toHaveBeenCalledTimes(1);
    await rm(linkPath2, { force: true });

    setWslNativeFsEnabledOverride(true);
    const restoredWarning = await writesToggle.create(linkPath1, sourcePath1, vi.fn());
    expect(restoredWarning).toBeUndefined();
    expect(createWslToggle).toHaveBeenCalledTimes(2);
  });

  it('preserves standard non-WSL creation behavior', async () => {
    const { root, dir } = await createFixtureRoot();
    const check = vi.fn();
    const writes = await projectSkillLinkWrites(root, check);
    const linkPath = path.join(dir, '.claude', 'skills', 'grill-me');
    const sourcePath = path.join(dir, '.agents', 'skills', 'grill-me');
    const target =
      process.platform === 'win32' ? sourcePath : path.relative(path.dirname(linkPath), sourcePath);
    const warning = await writes.create(linkPath, target, check);
    expect(warning).toBeUndefined();
  });
});
