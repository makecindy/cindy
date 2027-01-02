import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_ROOT = vi.hoisted(() => {
  const { mkdtempSync } = process.getBuiltinModule('node:fs');
  const { tmpdir } = process.getBuiltinModule('node:os');
  return mkdtempSync(process.getBuiltinModule('node:path').join(tmpdir(), 'xdt-learn-profile-test-'));
});

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => `${TEST_ROOT}/userData`) },
}));
vi.mock('../../appSessionState', () => ({
  activeOwnerScopeKey: () => 'test-owner',
  ownerScopedUserDataPath: (...parts: string[]) =>
    `${TEST_ROOT}/userData/owners/test-owner/${parts.join('/')}`,
}));
vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../maker-host/memory-settings-store', () => ({
  readMemorySettings: vi.fn(() => ({ maker: true, claudeCode: true, codex: true })),
}));

import {
  collectLearnProfile,
  collectUserProfile,
  formatProfileBlock,
  PROFILE_TOTAL_CHAR_BUDGET,
  type ProfileShard,
} from '../profile';
import { readMemorySettings } from '../../maker-host/memory-settings-store';


const shard = (over: Partial<ProfileShard> = {}): ProfileShard => ({
  type: 'user',
  title: 'Chris 的偏好',
  body: '简洁高效,中文交流',
  sourceLabel: '',
  ...over,
});

afterAll(() => fs.promises.rm(TEST_ROOT, { recursive: true, force: true }));

beforeEach(async () => {
  await fs.promises.rm(TEST_ROOT, { recursive: true, force: true });
  vi.mocked(readMemorySettings).mockReturnValue({ maker: true, claudeCode: true, codex: true });
});

describe('formatProfileBlock', () => {
  it('renders user shards without a project label, scoped shards with one', () => {
    const block = formatProfileBlock([
      shard(),
      shard({ type: 'feedback', title: 'PR 跟进', body: '要查 reviewThreads', sourceLabel: 'xdt-maker' }),
    ]);
    expect(block).toContain('--- Chris 的偏好 (user) ---');
    expect(block).toContain('--- PR 跟进 (feedback, project: xdt-maker) ---');
    expect(block).toContain('要查 reviewThreads');
  });

  it('returns empty string for no shards', () => {
    expect(formatProfileBlock([])).toBe('');
  });

  it('stops at the total char budget instead of overflowing', () => {
    const big = 'x'.repeat(1200);
    const many = Array.from({ length: 20 }, (_, i) => shard({ title: `t${i}`, body: big }));
    const block = formatProfileBlock(many);
    expect(block.length).toBeLessThanOrEqual(PROFILE_TOTAL_CHAR_BUDGET + 100);
  });

  it('redacts sensitive title and source label metadata', () => {
    const block = formatProfileBlock([
      shard({
        title: 'alice@example.com',
        sourceLabel: 'ops.internal',
      }),
    ]);
    expect(block).not.toContain('alice@example.com');
    expect(block).not.toContain('ops.internal');
    expect(block).toContain('[REDACTED:email]');
    expect(block).toContain('[REDACTED:internal-address]');
  });
});

describe('collectUserProfile', () => {
  it('returns empty when Maker Memory is disabled', async () => {
    vi.mocked(readMemorySettings).mockReturnValue({ maker: false, claudeCode: true, codex: true });

    const profile = await collectUserProfile(null);

    expect(profile).toEqual({ block: '', used: false });
  });

  it('uses current preferences and only the originating project context after edits and deletions', async () => {
    const owner = path.join(TEST_ROOT, 'userData', 'owners', 'test-owner');
    const project = path.join(TEST_ROOT, 'project');
    const { memoryScopeDirName, resolveMemoryScopeKey, SUBSCOPE_MERGE_RECEIPT, buildMemoryScopeKey } = await import('@cindy/maker-core');
    const projectRoot = path.join(owner, 'maker-memory', memoryScopeDirName(await resolveMemoryScopeKey(project)));
    const account = path.join(owner, 'user-memory');
    await fs.promises.mkdir(projectRoot, { recursive: true });
    await fs.promises.writeFile(path.join(projectRoot, 'meta.json'), JSON.stringify({ absPath: await resolveMemoryScopeKey(project) }));
    await fs.promises.mkdir(account, { recursive: true });
    await fs.promises.writeFile(path.join(projectRoot, 'user_tone.md'), 'project-only preference');
    await fs.promises.writeFile(path.join(projectRoot, 'project_rule.md'), 'origin rule');
    const pref = path.join(account, 'feedback_tone.md');
    await fs.promises.writeFile(pref, 'updated preference');
    const current = await collectUserProfile(project);
    const alias = path.join(TEST_ROOT, 'linked-owner');
    await fs.promises.symlink(path.resolve(owner), alias, process.platform === 'win32' ? 'junction' : 'dir');
    expect(await collectLearnProfile(project, () => alias)).toEqual(current);
    expect(current.block).toContain('origin rule');
    expect(current.block).toContain('updated preference');
    expect(current.block).toContain('project-only preference');
    await fs.promises.unlink(pref);
    const after = await collectUserProfile(project);
    expect(after.block).toContain('origin rule');
    expect(after.block).not.toContain('updated preference');
    expect(after.block).toContain('project-only preference');
    expect((await collectUserProfile(buildMemoryScopeKey(project, 'remote'))).used).toBe(false);
    await fs.promises.writeFile(path.join(projectRoot, SUBSCOPE_MERGE_RECEIPT), '{}');
    expect((await collectUserProfile(project)).used).toBe(false);
    expect((await collectUserProfile(null)).used).toBe(false);
  });

  it('ignores linked account entries while reading neighboring regular entries', async () => {
    const owner = path.join(TEST_ROOT, 'userData', 'owners', 'test-owner');
    const account = path.join(owner, 'user-memory');
    await fs.promises.mkdir(account, { recursive: true });
    const fixture = path.join(owner, 'fixture.md');
    await fs.promises.writeFile(fixture, 'linked fixture');
    try {
      await fs.promises.symlink(fixture, path.join(account, 'user_link.md'), 'file');
    } catch (error) {
      if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      await fs.promises.symlink(owner, path.join(account, 'user_link.md'), 'junction');
    }
    await fs.promises.writeFile(path.join(account, 'user_regular.md'), 'regular fixture');
    const profile = await collectUserProfile(null);
    expect(profile.block).toContain('regular fixture');
    expect(profile.block).not.toContain('linked fixture');
  });

  it('redacts shard frontmatter titles before building the prompt block', async () => {
    const dir = path.join(
      TEST_ROOT,
      'userData',
      'owners',
      'test-owner',
      'user-memory',
    );
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(
      path.join(dir, 'user_contact.md'),
      '---\ntitle: "contact alice@example.com"\n---\nPrefers short replies.\n',
      'utf8',
    );

    const profile = await collectUserProfile(null);

    expect(profile.used).toBe(true);
    expect(profile.block).not.toContain('alice@example.com');
    expect(profile.block).toContain('[REDACTED:email]');
    expect(profile.block).toContain('Prefers short replies.');
  });
});
