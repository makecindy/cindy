import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  root: '',
  warnCalls: [] as Array<{ message: string; meta?: unknown }>,
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/never-used-936b' } }));
vi.mock('../../../appSessionState.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../appSessionState.js')>()),
  ownerScopedUserDataPath: (...parts: string[]) => path.join(h.root, ...parts),
}));
vi.mock('../../../logger.js', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: (message: string, meta?: unknown) => {
      h.warnCalls.push({ message, meta });
    },
    error: vi.fn(),
    debug: vi.fn(),
  }),
  maskPath: (p: string) => p,
}));

import { encodeFeishuLaneUserId } from '@cindy/im';
import { IM_DEFAULT_SETTINGS } from '../../../../shared/imDefaultSettings.js';
import { bindImRuntimeFixture } from '../../__tests__/bindImRuntimeFixture.js';
import {
  imChatMembersAllowed,
  imChatSettingsFile,
  isImChatMembersSeeded,
  listImChatSettings,
  seedImChatMembers,
  writeImChatSettings,
  __testing as storeTesting,
} from '../chatSettingsStore.js';
import {
  imChatPermissionMode,
  imChatProjectDefaults,
  withImChatOverrides,
} from '../chatOverrides.js';
import { createPersonalGuestGate, __testing as gateTesting } from '../guestGate.js';
import { setImProjectPorts } from '../imProjectPorts.js';

bindImRuntimeFixture({
  readDefaults: () => ({ ...IM_DEFAULT_SETTINGS, permissionMode: 'auto', groupPermissionMode: 'auto' }),
});

function createRoot(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  h.root = dir;
  return dir;
}

function tryCreateSymlink(target: string, linkPath: string): { ok: true } | { ok: false; code: string } {
  try {
    fs.symlinkSync(target, linkPath);
    return { ok: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN';
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
      return { ok: false, code };
    }
    throw error;
  }
}

describe('936-b fail-closed IM chat settings (chatSettingsStore + chatOverrides + guestGate)', () => {
  const tempDirs: string[] = [];

  function makeIsolatedRoot(prefix: string): string {
    const dir = createRoot(prefix);
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    h.warnCalls = [];
    storeTesting.resetCache();
    gateTesting.reset();
    setImProjectPorts(null);
  });

  afterEach(() => {
    setImProjectPorts(null);
    storeTesting.resetCache();
    gateTesting.reset();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
    h.root = '';
  });

  it('denies members and narrows permission to ask on corrupt JSON without caching empty doc, and recovers on same-metadata rewrite', () => {
    const root = makeIsolatedRoot('cindy-936b-corrupt-');
    const file = imChatSettingsFile('telegram', root);
    const valid = JSON.stringify({
      version: 1,
      bots: { 'bot-1': { groups: { '-100123': { members: true, permissionMode: 'acceptEdits' } } } },
    });
    const corruptSameLen = '{'.repeat(Buffer.byteLength(valid, 'utf-8'));
    fs.writeFileSync(file, corruptSameLen, 'utf-8');
    const statBefore = fs.statSync(file);

    expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', root)).toBe(false);
    expect(imChatPermissionMode('telegram', 'bot-1', '-100123', 'auto')).toBe('ask');

    fs.writeFileSync(file, valid, 'utf-8');
    fs.utimesSync(file, statBefore.atime, statBefore.mtime);

    expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', root)).toBe(true);
    expect(imChatPermissionMode('telegram', 'bot-1', '-100123', 'auto')).toBe('acceptEdits');
  });

  it('never reuses hot cache with members=true / auto to authorize after file is swapped to unreadable (same size+mtime), including chats absent from old cache', () => {
    const root = makeIsolatedRoot('cindy-936b-hot-cache-');
    const file = imChatSettingsFile('telegram', root);
    const valid = JSON.stringify({
      version: 1,
      bots: { 'bot-1': { groups: { '-100123': { members: true, permissionMode: 'auto' } } } },
    });
    fs.writeFileSync(file, valid, 'utf-8');
    const statBefore = fs.statSync(file);

    expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', root)).toBe(true);
    expect(imChatPermissionMode('telegram', 'bot-1', '-100123', 'auto')).toBe('auto');

    const corruptSameLen = '{'.repeat(Buffer.byteLength(valid, 'utf-8'));
    fs.writeFileSync(file, corruptSameLen, 'utf-8');
    fs.utimesSync(file, statBefore.atime, statBefore.mtime);

    expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', root)).toBe(false);
    expect(imChatMembersAllowed('telegram', 'bot-1', '-100999', root)).toBe(false);
    expect(imChatPermissionMode('telegram', 'bot-1', '-100123', 'bypassPermissions')).toBe('ask');
    expect(imChatPermissionMode('telegram', 'bot-1', '-100999', 'auto')).toBe('ask');
    expect(listImChatSettings('telegram', 'bot-1', root)).toMatchObject([
      { chatId: '-100123', settings: { members: true, permissionMode: 'auto' } },
    ]);
  });

  it('replaces hot cache with restricted ask/deny on first-read EBUSY after file changes to closed/ask and forces fresh read on recovery', () => {
    const root = makeIsolatedRoot('cindy-936b-ebusy-replace-');
    const file = imChatSettingsFile('telegram', root);
    const openDoc = JSON.stringify({
      version: 1,
      bots: { 'bot-1': { groups: { '-100123': { members: true, permissionMode: 'auto' } } } },
    });
    fs.writeFileSync(file, openDoc, 'utf-8');
    expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', root)).toBe(true);
    expect(imChatPermissionMode('telegram', 'bot-1', '-100123', 'auto')).toBe('auto');

    const closedDoc = JSON.stringify({
      version: 1,
      bots: { 'bot-1': { groups: { '-100123': { members: false, permissionMode: 'ask' } } } },
    });
    fs.writeFileSync(file, closedDoc, 'utf-8');

    const origOpenSync = fs.openSync;
    const origReadFileSync = fs.readFileSync;
    let injectBusy = true;
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
      if (injectBusy && String(args[0]) === file) {
        injectBusy = false;
        throw Object.assign(new Error('EBUSY once'), { code: 'EBUSY' });
      }
      return origOpenSync(...(args as Parameters<typeof fs.openSync>));
    });
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation((...args) => {
      if (injectBusy && String(args[0]) === file) {
        injectBusy = false;
        throw Object.assign(new Error('EBUSY once'), { code: 'EBUSY' });
      }
      return origReadFileSync(...(args as Parameters<typeof fs.readFileSync>));
    });
    try {
      expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', root)).toBe(false);
      expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', root)).toBe(false);
      expect(imChatPermissionMode('telegram', 'bot-1', '-100123', 'auto')).toBe('ask');
      expect(listImChatSettings('telegram', 'bot-1', root)).toMatchObject([
        { chatId: '-100123', settings: { members: false, permissionMode: 'ask' } },
      ]);
    } finally {
      readSpy.mockRestore();
      openSpy.mockRestore();
    }
  });

  it('isolates cross-root cache so readable root A never authorizes unreadable root B', () => {
    const rootA = makeIsolatedRoot('cindy-936b-root-a-');
    const rootB = makeIsolatedRoot('cindy-936b-root-b-');
    const fileA = imChatSettingsFile('telegram', rootA);
    const fileB = imChatSettingsFile('telegram', rootB);

    fs.writeFileSync(
      fileA,
      JSON.stringify({
        version: 1,
        bots: { 'bot-1': { groups: { '-100123': { members: true, permissionMode: 'auto' } } } },
      }),
      'utf-8',
    );
    fs.writeFileSync(fileB, '{corrupt-root-b', 'utf-8');

    expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', rootA)).toBe(true);
    expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', rootB)).toBe(false);
    expect(listImChatSettings('telegram', 'bot-1', rootB)).toEqual([]);
    expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', rootA)).toBe(true);
  });

  it('does not treat main-missing + corrupt .bak as both-missing; denies members and refuses writes/seed before entering atomicWriteFileSync while preserving .bak', () => {
    const root = makeIsolatedRoot('cindy-936b-corrupt-bak-');
    const file = imChatSettingsFile('telegram', root);
    const bak = `${file}.bak`;
    const corruptBak = '{corrupt-backup';
    fs.writeFileSync(bak, corruptBak, 'utf-8');

    const origOpen = fs.openSync;
    let tmpCreateAttempts = 0;
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
      if (String(args[0]).endsWith('.tmp')) tmpCreateAttempts += 1;
      return origOpen(...(args as Parameters<typeof fs.openSync>));
    });
    const assertWriter = vi.fn();
    try {
      expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', root)).toBe(false);
      expect(() => writeImChatSettings('telegram', 'bot-1', '-100123', { members: true }, 'G', root, assertWriter)).toThrow();
      expect(() => seedImChatMembers('telegram', 'bot-1', [{ chatId: '-100123', name: 'G' }], root)).toThrow();
      expect(assertWriter).not.toHaveBeenCalled();
      expect(tmpCreateAttempts).toBe(0);
      expect(fs.existsSync(bak)).toBe(true);
      expect(fs.existsSync(file)).toBe(false);
      expect(fs.readFileSync(bak, 'utf-8')).toBe(corruptBak);
    } finally {
      openSpy.mockRestore();
    }
  });

  it('does not treat main-missing + dangling-symlink .bak (including simulated Windows no-O_NOFOLLOW ENOENT) as both-missing; denies members and refuses writes/seed', (ctx) => {
    const root = makeIsolatedRoot('cindy-936b-dangling-bak-');
    const file = imChatSettingsFile('telegram', root);
    const bak = `${file}.bak`;
    const linkRes = tryCreateSymlink(path.join(root, 'missing-target.json'), bak);
    if (!linkRes.ok) {
      ctx.skip(`Windows unprivileged symlink creation unavailable (${linkRes.code}); covered by mocked symlink tests`);
      return;
    }

    const origOpenSync = fs.openSync;
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
      if (String(args[0]) === bak) {
        throw Object.assign(new Error('ENOENT simulated windows no-O_NOFOLLOW'), { code: 'ENOENT' });
      }
      return origOpenSync(...(args as Parameters<typeof fs.openSync>));
    });
    try {
      expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', root)).toBe(false);
      expect(() => writeImChatSettings('telegram', 'bot-1', '-100123', { members: true }, 'G', root)).toThrow();
      expect(() => seedImChatMembers('telegram', 'bot-1', [{ chatId: '-100123', name: 'G' }], root)).toThrow();
      expect(fs.lstatSync(bak).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      openSpy.mockRestore();
    }
  });

  it('does not treat main-missing + .bak EACCES probe failure as both-missing; denies members and refuses writes/seed', () => {
    const root = makeIsolatedRoot('cindy-936b-bak-eacces-');
    const file = imChatSettingsFile('telegram', root);
    const bak = `${file}.bak`;

    const origLstat = fs.lstatSync;
    const origStat = fs.statSync;
    const origExists = fs.existsSync;
    const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation((...args) => {
      if (String(args[0]) === bak) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return origLstat(...(args as Parameters<typeof fs.lstatSync>));
    });
    const statSpy = vi.spyOn(fs, 'statSync').mockImplementation((...args) => {
      if (String(args[0]) === bak) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return origStat(...(args as Parameters<typeof fs.statSync>));
    });
    const existsSpy = vi.spyOn(fs, 'existsSync').mockImplementation((p) => {
      if (String(p) === bak) return false;
      return origExists(p);
    });
    try {
      expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', root)).toBe(false);
      expect(() => writeImChatSettings('telegram', 'bot-1', '-100123', { members: true }, 'G', root)).toThrow();
      expect(() => seedImChatMembers('telegram', 'bot-1', [{ chatId: '-100123', name: 'G' }], root)).toThrow();
    } finally {
      existsSpy.mockRestore();
      statSpy.mockRestore();
      lstatSpy.mockRestore();
    }
  });

  it('rejects valid symlink and dangling symlink on main file (including simulated Windows no-O_NOFOLLOW ENOENT) on reads, writes, and seed', (ctx) => {
    const rootValid = makeIsolatedRoot('cindy-936b-main-symlink-');
    const external = path.join(rootValid, 'external.json');
    const externalRaw = JSON.stringify({
      version: 1,
      bots: { 'bot-1': { groups: { '-100123': { members: true, permissionMode: 'auto' } } } },
    });
    fs.writeFileSync(external, externalRaw, 'utf-8');
    const validLink = imChatSettingsFile('telegram', rootValid);
    const linkRes = tryCreateSymlink(external, validLink);
    if (!linkRes.ok) {
      ctx.skip(`Windows unprivileged symlink creation unavailable (${linkRes.code}); covered by mocked symlink tests`);
      return;
    }

    expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', rootValid)).toBe(false);
    expect(() => writeImChatSettings('telegram', 'bot-1', '-100123', { members: false }, 'G', rootValid)).toThrow();
    expect(() => seedImChatMembers('telegram', 'bot-1', [{ chatId: '-100123', name: 'G' }], rootValid)).toThrow();
    expect(fs.lstatSync(validLink).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(external, 'utf-8')).toBe(externalRaw);

    const rootDangling = makeIsolatedRoot('cindy-936b-main-dangling-');
    const danglingLink = imChatSettingsFile('telegram', rootDangling);
    fs.symlinkSync(path.join(rootDangling, 'absent.json'), danglingLink);

    expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', rootDangling)).toBe(false);
    expect(() => writeImChatSettings('telegram', 'bot-1', '-100123', { members: true }, 'G', rootDangling)).toThrow();
    expect(() => seedImChatMembers('telegram', 'bot-1', [{ chatId: '-100123', name: 'G' }], rootDangling)).toThrow();
    expect(fs.lstatSync(danglingLink).isSymbolicLink()).toBe(true);
  });

  it('rejects lstat-reported symlinks on main and .bak without OS symlink privilege and without opening the target', () => {
    const root = makeIsolatedRoot('cindy-936b-mock-symlink-');
    const file = imChatSettingsFile('telegram', root);
    const bak = `${file}.bak`;
    const fakeLinkStat = {
      isSymbolicLink: () => true,
      isFile: () => false,
      size: 0n,
      dev: 1n,
      ino: 2n,
      mode: 0o120777n,
      mtimeNs: 1n,
      ctimeNs: 1n,
    } as unknown as fs.BigIntStats;

    const origLstat = fs.lstatSync;
    const origOpen = fs.openSync;
    let openedBlocked = 0;
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
      if (String(args[0]) === file || String(args[0]) === bak) openedBlocked += 1;
      return origOpen(...(args as Parameters<typeof fs.openSync>));
    });
    let mode: 'main' | 'bak' = 'main';
    const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation((...args) => {
      const target = String(args[0]);
      if (mode === 'main' && target === file) return fakeLinkStat;
      if (mode === 'bak' && target === bak) return fakeLinkStat;
      return origLstat(...(args as Parameters<typeof fs.lstatSync>));
    });
    try {
      expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', root)).toBe(false);
      expect(() => writeImChatSettings('telegram', 'bot-1', '-100123', { members: true }, 'G', root)).toThrow();
      expect(() => seedImChatMembers('telegram', 'bot-1', [{ chatId: '-100123', name: 'G' }], root)).toThrow();

      mode = 'bak';
      expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', root)).toBe(false);
      expect(() => writeImChatSettings('telegram', 'bot-1', '-100123', { members: true }, 'G', root)).toThrow();
      expect(() => seedImChatMembers('telegram', 'bot-1', [{ chatId: '-100123', name: 'G' }], root)).toThrow();
      expect(openedBlocked).toBe(0);
    } finally {
      lstatSpy.mockRestore();
      openSpy.mockRestore();
    }
  });

  it('rejects swapped-to-dangling-symlink ENOENT during openSync without OS symlink privilege', () => {
    const root = makeIsolatedRoot('cindy-936b-mock-swapped-link-');
    const file = imChatSettingsFile('telegram', root);
    const valid = JSON.stringify({
      version: 1,
      bots: { 'bot-1': { groups: { '-100123': { members: true, permissionMode: 'auto' } } } },
    });
    fs.writeFileSync(file, valid, 'utf-8');

    const fakeLinkStat = {
      isSymbolicLink: () => true,
      isFile: () => false,
      size: 0n,
      dev: 1n,
      ino: 3n,
      mode: 0o120777n,
      mtimeNs: 1n,
      ctimeNs: 1n,
    } as unknown as fs.BigIntStats;

    const origLstat = fs.lstatSync;
    const origOpen = fs.openSync;
    let swapped = false;
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
      if (String(args[0]) === file) {
        swapped = true;
        throw Object.assign(new Error('ENOENT dangling link'), { code: 'ENOENT' });
      }
      return origOpen(...(args as Parameters<typeof fs.openSync>));
    });
    const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation((...args) => {
      if (swapped && String(args[0]) === file) return fakeLinkStat;
      return origLstat(...(args as Parameters<typeof fs.lstatSync>));
    });
    try {
      expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', root)).toBe(false);
      expect(imChatPermissionMode('telegram', 'bot-1', '-100123', 'auto')).toBe('ask');
    } finally {
      lstatSpy.mockRestore();
      openSpy.mockRestore();
    }
  });

  it('rejects unknown document version and malformed bots field instead of silently resetting to empty defaults', () => {
    const root = makeIsolatedRoot('cindy-936b-bad-version-');
    const file = imChatSettingsFile('telegram', root);
    const unknownVer = JSON.stringify({ version: 99, bots: {} });
    fs.writeFileSync(file, unknownVer, 'utf-8');

    expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', root)).toBe(false);
    expect(() => writeImChatSettings('telegram', 'bot-1', '-100123', { members: true }, 'G', root)).toThrow();
    expect(() => seedImChatMembers('telegram', 'bot-1', [{ chatId: '-100123', name: 'G' }], root)).toThrow();
    expect(fs.readFileSync(file, 'utf-8')).toBe(unknownVer);
  });

  it('narrows permissionMode to ask in chatOverrides.imChatProjectDefaults when chat settings file turns unreadable after async project resolution', async () => {
    const root = makeIsolatedRoot('cindy-936b-project-async-');
    const projectDir = path.join(root, 'proj-a');
    fs.mkdirSync(projectDir, { recursive: true });
    const file = imChatSettingsFile('feishu', root);
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        bots: {
          cli_bot: {
            groups: {
              oc_group1: {
                name: 'Group 1',
                projectDir,
                route: null,
                permissionMode: 'ask',
                members: true,
                membersPaused: false,
                memberLimit: null,
              },
            },
          },
        },
      }),
      'utf-8',
    );

    setImProjectPorts({
      projectWorkspaces: () => ({ projA: projectDir }),
      syncProjectWorkspaces: async () => {},
      projectPermissionMode: () => 'bypassPermissions',
      projectFingerprint: () => 'fp-1',
      resolveProject: async () => {
        fs.writeFileSync(file, '{corrupt-mid-resolve', 'utf-8');
        return {
          agentKind: 'codex',
          model: 'gpt-5.5',
          effort: 'high',
          providerId: 'openai',
          permissionMode: 'bypassPermissions',
          fingerprint: 'fp-resolved',
        };
      },
      listProviders: async () => [],
    });

    const lane = encodeFeishuLaneUserId('oc_group1', 'ou_user1');
    const defaults = imChatProjectDefaults('feishu', 'cli_bot', lane, projectDir);
    expect(defaults).not.toBeNull();
    const resolved = await defaults!.resolve(null);
    expect(resolved.permissionMode).toBe('ask');
  });

  it('narrows permissionMode to ask in withImChatOverrides.permissionModeFor when chat settings file is unreadable', () => {
    const root = makeIsolatedRoot('cindy-936b-overrides-perm-');
    const file = imChatSettingsFile('feishu', root);
    fs.writeFileSync(file, '{corrupt-overrides', 'utf-8');

    const baseNs = {
      source: 'feishu' as const,
      permissionModeFor: () => 'bypassPermissions' as const,
    } as never;
    const wrapped = withImChatOverrides('feishu', baseNs, () => false);
    const groupLane = encodeFeishuLaneUserId('oc_group1', 'ou_user1');
    const dmLane = 'ou_direct_user';

    expect(wrapped.permissionModeFor!(groupLane, 'bypassPermissions', 'cli_bot')).toBe('ask');
    expect(wrapped.permissionModeFor!(dmLane, 'bypassPermissions', 'cli_bot')).toBe('ask');
  });

  it('rejects malformed v1 structures and authorization fields while accepting valid sparse entries', async () => {
    const badPayloads = [
      JSON.stringify({ version: 1 }),
      JSON.stringify({ version: 1, bots: { 'bot-1': { groups: [] } } }),
      JSON.stringify({ version: 1, bots: { 'bot-1': { groups: { '-100123': 42 } } } }),
      JSON.stringify({
        version: 1,
        bots: { 'bot-1': { groups: { '-100123': { members: 'false', permissionMode: 'broken' } } } },
      }),
      JSON.stringify({
        version: 1,
        bots: { 'bot-1': { groups: { '-100123': { members: true, membersPaused: 'true' } } } },
      }),
      JSON.stringify({
        version: 1,
        bots: { 'bot-1': { groups: { '-100123': { members: true, memberLimit: 999 } } } },
      }),
      JSON.stringify({
        version: 1,
        bots: { 'bot-1': { seeded: 'yes', groups: {} } },
      }),
    ];

    for (const [idx, raw] of badPayloads.entries()) {
      const root = makeIsolatedRoot(`cindy-936b-bad-schema-${idx}-`);
      const file = imChatSettingsFile('telegram', root);
      fs.writeFileSync(file, raw, 'utf-8');

      expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', root)).toBe(false);
      expect(imChatPermissionMode('telegram', 'bot-1', '-100123', 'bypassPermissions')).toBe('ask');
      const gate = createPersonalGuestGate('telegram', () => 'paused');
      expect(await gate.admit({ contextId: 'bot-1', senderId: 'g/-100123' } as never, vi.fn(async () => {}))).toBe(false);
      expect(() => writeImChatSettings('telegram', 'bot-1', '-100123', { members: true }, 'G', root)).toThrow();
      expect(() => seedImChatMembers('telegram', 'bot-1', [{ chatId: '-100123', name: 'G' }], root)).toThrow();
      expect(fs.readFileSync(file, 'utf-8')).toBe(raw);
    }

    const sparseRoot = makeIsolatedRoot('cindy-936b-sparse-valid-');
    const sparseFile = imChatSettingsFile('telegram', sparseRoot);
    fs.writeFileSync(
      sparseFile,
      JSON.stringify({
        version: 1,
        bots: {
          'bot-1': {
            groups: {
              '-100123': {
                name: 'Sparse Group',
                projectDir: null,
                route: null,
                permissionMode: null,
                members: null,
                membersPaused: false,
                memberLimit: null,
                receiveTopicVideos: 'yes',
              },
            },
          },
          'bot-seeded-only': {
            seeded: true,
          },
        },
      }),
      'utf-8',
    );
    expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', sparseRoot)).toBe(true);
    expect(imChatPermissionMode('telegram', 'bot-1', '-100123', 'auto')).toBe('auto');
    expect(listImChatSettings('telegram', 'bot-1', sparseRoot)[0]?.settings.receiveTopicVideos).toBeUndefined();
    expect(imChatMembersAllowed('telegram', 'bot-seeded-only', '-100123', sparseRoot)).toBe(true);
    expect(() => writeImChatSettings('telegram', 'bot-1', '-100123', { permissionMode: 'ask' }, 'Sparse Group', sparseRoot)).not.toThrow();
    expect(imChatPermissionMode('telegram', 'bot-1', '-100123', 'auto')).toBe('ask');

    for (const badSeeded of [
      JSON.stringify({ version: 1, bots: { 'bot-1': { seeded: false } } }),
      JSON.stringify({ version: 1, bots: { 'bot-1': { seeded: true, groups: [] } } }),
      JSON.stringify({ version: 1, bots: { 'bot-1': {} } }),
    ]) {
      const r = makeIsolatedRoot('cindy-936b-bad-seeded-');
      fs.writeFileSync(imChatSettingsFile('telegram', r), badSeeded, 'utf-8');
      expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', r)).toBe(false);
      expect(() => writeImChatSettings('telegram', 'bot-1', '-100123', { members: true }, 'G', r)).toThrow('telegram-chat-settings.json');
    }
  });

  it('re-checks main before trusting .bak or concluding both-missing when closed main appears during backup read', () => {
    const rootBak = makeIsolatedRoot('cindy-936b-bak-main-race-');
    const fileBak = imChatSettingsFile('telegram', rootBak);
    const bak = `${fileBak}.bak`;
    fs.writeFileSync(
      bak,
      JSON.stringify({
        version: 1,
        bots: { 'bot-1': { groups: { '-100123': { members: true, permissionMode: 'auto' } } } },
      }),
      'utf-8',
    );

    const origOpen = fs.openSync;
    let injectedDuringBakOpen = false;
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
      if (!injectedDuringBakOpen && String(args[0]) === bak) {
        injectedDuringBakOpen = true;
        fs.writeFileSync(
          fileBak,
          JSON.stringify({
            version: 1,
            bots: { 'bot-1': { groups: { '-100123': { members: false, permissionMode: 'ask' } } } },
          }),
          'utf-8',
        );
      }
      return origOpen(...(args as Parameters<typeof fs.openSync>));
    });
    try {
      expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', rootBak)).toBe(false);
      expect(injectedDuringBakOpen).toBe(true);
      expect(imChatPermissionMode('telegram', 'bot-1', '-100123', 'bypassPermissions')).toBe('ask');
    } finally {
      openSpy.mockRestore();
    }

    const rootMissing = makeIsolatedRoot('cindy-936b-missing-main-race-');
    const fileMissing = imChatSettingsFile('telegram', rootMissing);
    const bakMissing = `${fileMissing}.bak`;
    const origLstat = fs.lstatSync;
    let injectedDuringBakLstat = false;
    const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation((...args) => {
      const res = origLstat(...(args as Parameters<typeof fs.lstatSync>));
      if (!injectedDuringBakLstat && String(args[0]) === bakMissing) {
        injectedDuringBakLstat = true;
        fs.writeFileSync(
          fileMissing,
          JSON.stringify({
            version: 1,
            bots: { 'bot-1': { groups: { '-100123': { members: false, permissionMode: 'ask' } } } },
          }),
          'utf-8',
        );
      }
      return res;
    });
    try {
      expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', rootMissing)).toBe(false);
      expect(injectedDuringBakLstat).toBe(true);
      expect(imChatPermissionMode('telegram', 'bot-1', '-100123', 'bypassPermissions')).toBe('ask');
    } finally {
      lstatSpy.mockRestore();
    }
  });

  it('uses parent atomicWriteFileSync after strict pre-write gate: supports assertWriter, clean busy retry, valid .bak transition, and stale .bak cleanup', () => {
    const validDoc = JSON.stringify({
      version: 1,
      bots: { 'bot-1': { groups: { '-100123': { members: false, permissionMode: 'ask' } } } },
    });

    const assertRoot = makeIsolatedRoot('cindy-936b-assert-writer-');
    const assertFile = imChatSettingsFile('telegram', assertRoot);
    fs.writeFileSync(assertFile, validDoc, 'utf-8');
    expect(() => writeImChatSettings('telegram', 'bot-1', '-100456', { permissionMode: 'auto' }, 'Other', assertRoot, () => {
      throw new Error('WRITER_BLOCKED');
    })).toThrow('WRITER_BLOCKED');
    expect(fs.readFileSync(assertFile, 'utf-8')).toBe(validDoc);

    const origRename = fs.renameSync;
    for (const op of ['write', 'seed'] as const) {
      const cleanRoot = makeIsolatedRoot(`cindy-936b-clean-busy-${op}-`);
      const cleanFile = imChatSettingsFile('telegram', cleanRoot);
      fs.writeFileSync(cleanFile, validDoc, 'utf-8');
      let attempts = 0;
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (String(to) === cleanFile && ++attempts === 1) {
          throw Object.assign(new Error('EBUSY clean'), { code: 'EBUSY' });
        }
        return origRename(from, to);
      });
      try {
        if (op === 'write') {
          writeImChatSettings('telegram', 'bot-1', '-100456', { permissionMode: 'ask' }, 'Other', cleanRoot);
        } else {
          seedImChatMembers('telegram', 'bot-1', [{ chatId: '-100456', name: 'Other' }], cleanRoot);
        }
        expect(attempts).toBe(2);
        expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', cleanRoot)).toBe(false);
        expect(fs.readdirSync(cleanRoot).filter((n) => n.endsWith('.tmp'))).toEqual([]);
      } finally {
        renameSpy.mockRestore();
      }
    }

    const bakWriteRoot = makeIsolatedRoot('cindy-936b-bak-transition-');
    const bakWriteFile = imChatSettingsFile('telegram', bakWriteRoot);
    fs.writeFileSync(`${bakWriteFile}.bak`, validDoc, 'utf-8');
    expect(() => writeImChatSettings('telegram', 'bot-1', '-100456', { permissionMode: 'ask' }, 'Other', bakWriteRoot)).not.toThrow();
    expect(fs.existsSync(bakWriteFile)).toBe(true);
    expect(fs.existsSync(`${bakWriteFile}.bak`)).toBe(false);
    expect(fs.readdirSync(bakWriteRoot).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', bakWriteRoot)).toBe(false);
    expect(imChatPermissionMode('telegram', 'bot-1', '-100456', 'auto')).toBe('ask');

    const staleBakRoot = makeIsolatedRoot('cindy-936b-valid-main-corrupt-bak-');
    const staleBakFile = imChatSettingsFile('telegram', staleBakRoot);
    fs.writeFileSync(staleBakFile, validDoc, 'utf-8');
    fs.writeFileSync(`${staleBakFile}.bak`, '{stale-corrupt-bak', 'utf-8');
    expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', staleBakRoot)).toBe(false);
    expect(() => writeImChatSettings('telegram', 'bot-1', '-100456', { permissionMode: 'ask' }, 'Other', staleBakRoot)).not.toThrow();
    expect(fs.existsSync(`${staleBakFile}.bak`)).toBe(false);
    expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', staleBakRoot)).toBe(false);
  });

  it('handles ENOSPC during .tmp staging on write and seed for both-missing and lone-valid-.bak without leaving empty main or .tmp files', () => {
    const closedDoc = JSON.stringify({
      version: 1,
      bots: { 'bot-1': { groups: { '-100123': { members: false, permissionMode: 'ask' } } } },
    });

    for (const op of ['write', 'seed'] as const) {
      for (const initial of ['both-missing', 'lone-valid-bak'] as const) {
        const root = makeIsolatedRoot(`cindy-936b-tmp-enospc-${op}-${initial}-`);
        const file = imChatSettingsFile('telegram', root);
        const bak = `${file}.bak`;
        if (initial === 'lone-valid-bak') {
          fs.writeFileSync(bak, closedDoc, 'utf-8');
        }

        const origOpen = fs.openSync;
        const origWriteFile = fs.writeFileSync;
        let tmpFd: number | null = null;
        let injected = false;
        const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
          const fd = origOpen(...(args as Parameters<typeof fs.openSync>));
          if (String(args[0]).endsWith('.tmp')) {
            tmpFd = fd;
          }
          return fd;
        });
        const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((...args) => {
          if (tmpFd !== null && args[0] === tmpFd) {
            injected = true;
            throw Object.assign(new Error('ENOSPC staging tmp'), { code: 'ENOSPC' });
          }
          return origWriteFile(...(args as Parameters<typeof fs.writeFileSync>));
        });
        try {
          if (op === 'write') {
            expect(() => writeImChatSettings('telegram', 'bot-1', '-100123', { members: true, permissionMode: 'auto' }, 'Edit', root))
              .toThrow('ENOSPC');
          } else {
            expect(() => seedImChatMembers('telegram', 'bot-1', [{ chatId: '-100456', name: 'G' }], root))
              .toThrow('ENOSPC');
          }
        } finally {
          writeSpy.mockRestore();
          openSpy.mockRestore();
        }

        expect(injected).toBe(true);
        expect(fs.readdirSync(root).filter((n) => n.endsWith('.tmp'))).toEqual([]);

        if (initial === 'both-missing') {
          expect(fs.existsSync(file)).toBe(false);
          expect(fs.existsSync(bak)).toBe(false);
        } else {
          expect(fs.existsSync(file)).toBe(true);
          expect(fs.readFileSync(file, 'utf-8')).toBe(closedDoc);
          expect(fs.existsSync(bak)).toBe(false);
          expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', root)).toBe(false);
          expect(imChatPermissionMode('telegram', 'bot-1', '-100123', 'auto')).toBe('ask');
          expect(isImChatMembersSeeded('telegram', 'bot-1', root)).toBe(false);
        }

        expect(() => writeImChatSettings('telegram', 'bot-1', '-100789', { permissionMode: 'ask' }, 'After', root)).not.toThrow();
        if (initial === 'lone-valid-bak') {
          expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', root)).toBe(false);
        }
      }
    }
  });

  it('evaluates guestGate.admit members, membersPaused, and memberLimit from one strict snapshot without a two-read split', async () => {
    const root = makeIsolatedRoot('cindy-936b-guestgate-single-read-');
    const file = imChatSettingsFile('telegram', root);
    const openDoc = JSON.stringify({
      version: 1,
      bots: {
        'bot-1': {
          groups: {
            '-100123': {
              name: 'TG Group',
              projectDir: null,
              route: null,
              permissionMode: null,
              members: true,
              membersPaused: false,
              memberLimit: 10,
            },
          },
        },
      },
    });
    fs.writeFileSync(file, openDoc, 'utf-8');

    const origOpenSync = fs.openSync;
    let openHits = 0;
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
      if (String(args[0]) === file) openHits += 1;
      return origOpenSync(...(args as Parameters<typeof fs.openSync>));
    });
    try {
      const gate = createPersonalGuestGate('telegram', () => 'paused');
      const admittedFirst = await gate.admit(
        { contextId: 'bot-1', senderId: 'g/-100123' } as never,
        vi.fn(async () => {}),
      );
      expect(admittedFirst).toBe(true);
      expect(openHits).toBe(1);

      fs.writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          bots: {
            'bot-1': {
              groups: {
                '-100123': {
                  name: 'TG Group',
                  projectDir: null,
                  route: null,
                  permissionMode: null,
                  members: false,
                  membersPaused: false,
                  memberLimit: 10,
                },
              },
            },
          },
        }),
        'utf-8',
      );
      const admittedAfterClose = await gate.admit(
        { contextId: 'bot-1', senderId: 'g/-100123' } as never,
        vi.fn(async () => {}),
      );
      expect(admittedAfterClose).toBe(false);
      expect(openHits).toBe(2);
    } finally {
      openSpy.mockRestore();
    }

    const rootRace = makeIsolatedRoot('cindy-936b-guestgate-open-race-');
    const fileRace = imChatSettingsFile('telegram', rootRace);
    fs.writeFileSync(fileRace, openDoc, 'utf-8');
    let corruptedOnOpen = false;
    const openRaceSpy = vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
      const fd = origOpenSync(...(args as Parameters<typeof fs.openSync>));
      if (!corruptedOnOpen && String(args[0]) === fileRace) {
        corruptedOnOpen = true;
        fs.writeFileSync(fileRace, '{corrupt-during-admit-read-changed-size', 'utf-8');
      }
      return fd;
    });
    try {
      const gate = createPersonalGuestGate('telegram', () => 'paused');
      const admitted = await gate.admit(
        { contextId: 'bot-1', senderId: 'g/-100123' } as never,
        vi.fn(async () => {}),
      );
      expect(corruptedOnOpen).toBe(true);
      expect(admitted).toBe(false);
    } finally {
      openRaceSpy.mockRestore();
    }
  });

  it('recovers from valid .bak when main is missing (without moving .bak during read) and applies transport defaults when both main and .bak are truly missing', () => {
    const rootBak = makeIsolatedRoot('cindy-936b-valid-bak-');
    const fileBak = imChatSettingsFile('telegram', rootBak);
    const bak = `${fileBak}.bak`;
    fs.writeFileSync(
      bak,
      JSON.stringify({
        version: 1,
        bots: { 'bot-1': { groups: { '-100123': { members: false, permissionMode: 'ask' } } } },
      }),
      'utf-8',
    );
    expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', rootBak)).toBe(false);
    expect(imChatPermissionMode('telegram', 'bot-1', '-100123', 'auto')).toBe('ask');
    expect(fs.existsSync(fileBak)).toBe(false);
    expect(fs.existsSync(bak)).toBe(true);

    const rootMissing = makeIsolatedRoot('cindy-936b-both-missing-');
    expect(imChatMembersAllowed('telegram', 'bot-1', '-100123', rootMissing)).toBe(true);
    expect(imChatPermissionMode('telegram', 'bot-1', '-100123', 'auto')).toBe('auto');
  });

  it('rate-limits and sanitizes warn logs and pre-write errors with fixed filenames only, without leaking paths, group names, or raw JSON', () => {
    const root = makeIsolatedRoot('cindy-936b-warn-sanitize-');
    const file = imChatSettingsFile('telegram', root);
    fs.writeFileSync(file, '{"secret_token_xyz_936":', 'utf-8');

    for (let i = 0; i < 5; i += 1) {
      imChatMembersAllowed('telegram', 'bot-1', '-100123', root);
    }

    expect(h.warnCalls.length).toBe(1);
    const serializedWarns = JSON.stringify(h.warnCalls);
    expect(serializedWarns).not.toContain('secret_token_xyz_936');
    expect(serializedWarns).not.toContain(root);
    expect(serializedWarns).not.toContain('Expected');
    expect(serializedWarns).not.toContain('Unexpected end of JSON');

    let mainErr = '';
    try {
      writeImChatSettings('telegram', 'bot-1', '-100123', { permissionMode: 'ask' }, 'SecretGroupName936', root);
    } catch (error) {
      mainErr = error instanceof Error ? error.message : String(error);
    }
    expect(mainErr).toContain('telegram-chat-settings.json');
    expect(mainErr).not.toContain('.bak');
    expect(mainErr).not.toContain(root);
    expect(mainErr).not.toContain('SecretGroupName936');
    expect(mainErr).not.toContain('secret_token_xyz_936');

    const rootBak = makeIsolatedRoot('cindy-936b-err-bak-name-');
    const fileBak = imChatSettingsFile('feishu', rootBak);
    fs.writeFileSync(`${fileBak}.bak`, '{"secret_bak_936":', 'utf-8');
    let bakErr = '';
    try {
      writeImChatSettings('feishu', 'cli_bot', 'oc_g1', { permissionMode: 'ask' }, 'SecretFeishuGroup936', rootBak);
    } catch (error) {
      bakErr = error instanceof Error ? error.message : String(error);
    }
    expect(bakErr).toContain('feishu-group-settings.json.bak');
    expect(bakErr).not.toContain(rootBak);
    expect(bakErr).not.toContain('SecretFeishuGroup936');
    expect(bakErr).not.toContain('secret_bak_936');
  });
});
