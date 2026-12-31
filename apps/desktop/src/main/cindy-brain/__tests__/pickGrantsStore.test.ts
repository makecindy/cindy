import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';

const owner = vi.hoisted(() => ({ root: '', id: 'owner-a' }));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/never-used-here' } }));
vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...parts: string[]) => path.join(owner.root, owner.id, ...parts),
  activeOwnerScopeKey: () => `${owner.id}:1`,
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: () => {}, warn: () => {}, error: () => {} }) },
}));

const {
  __testing,
  GRANTS_PER_GHOST,
  getGhostPickedDirectory,
  issueGhostPickedDirectory,
} = await import('../pickGrantsStore');

let tmpRoot = '';

beforeEach(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-pick-grants-')));
  owner.root = path.join(tmpRoot, 'userdata');
  fs.mkdirSync(path.join(owner.root, owner.id), { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('normalize(台账清洗)', () => {
  it('保留 Windows 新目录引用，旧路径记录不自动生成引用', () => {
    const root = { ref: '00000000-0000-4000-8000-000000000001', path: 'C:\\projects\\chosen', dev: '1', ino: '2' };
    const highBitRoot = {
      ref: '00000000-0000-4000-8000-000000000002',
      path: 'C:\\projects\\high-bit',
      dev: '1',
      ino: '-6597773454096469751',
    };
    const malformedRoot = {
      ref: '00000000-0000-4000-8000-000000000003',
      path: 'C:\\projects\\high-bit',
      dev: '1',
      ino: 'not-an-int',
    };
    expect(__testing.normalize({
      grants: { g1: ['C:/projects/chosen', 'C:/projects/high-bit'] },
      roots: { g1: [root, highBitRoot, malformedRoot] },
    })).toEqual({
      grants: { g1: ['C:/projects/chosen', 'C:/projects/high-bit'] },
      roots: { g1: [root, highBitRoot] },
    });
    expect(__testing.normalize({ grants: { g1: ['C:/projects/chosen'] } })).toEqual({ grants: { g1: ['C:/projects/chosen'] } });
  });

  it('路径统一归一化存取:尾斜杠去掉,同目录不重复', () => {
    expect(
      __testing.normalize({
        grants: { g1: ['/proj/demo/', '/proj/demo', '/proj/other'] },
      }),
    ).toEqual({ grants: { g1: ['/proj/demo', '/proj/other'] } });
  });

  it('坏形态逐项丢弃:非字符串/空串/超长/整列表非数组', () => {
    expect(
      __testing.normalize({
        grants: {
          g1: ['', 42, 'x'.repeat(1025), '/ok'],
          g2: 'not-a-list',
          g3: [],
        },
      }),
    ).toEqual({ grants: { g1: ['/ok'] } });
    expect(__testing.normalize(null)).toEqual({ grants: {} });
    expect(__testing.normalize({ grants: 7 })).toEqual({ grants: {} });
  });

  it('每插件最多保留 GRANTS_PER_GHOST 条(读入时截断)', () => {
    const many = Array.from({ length: GRANTS_PER_GHOST + 3 }, (_, i) => `/proj/p${i}`);
    const out = __testing.normalize({ grants: { g1: many } });
    expect(out.grants.g1).toHaveLength(GRANTS_PER_GHOST);
    expect(out.grants.g1[0]).toBe('/proj/p0');
  });

  it('accepts optional birthtimeNs on roots, preserves legacy roots without it, and drops malformed birthtimeNs', () => {
    const dir = path.join(tmpRoot, 'folder');
    const normalized = __testing.normalize({
      grants: { g1: [dir] },
      roots: {
        g1: [
          { ref: '11111111-1111-1111-1111-111111111111', path: dir, dev: '100', ino: '200' },
          {
            ref: '22222222-2222-2222-2222-222222222222',
            path: dir,
            dev: '100',
            ino: '200',
            birthtimeNs: '3000',
          },
          {
            ref: '33333333-3333-3333-3333-333333333333',
            path: dir,
            dev: '100',
            ino: '200',
            birthtimeNs: 'not-a-number',
          },
          {
            ref: '44444444-4444-4444-4444-444444444444',
            path: dir,
            dev: '100',
            ino: '200',
            birthtimeNs: '-1',
          },
        ],
      },
    });
    expect(normalized.roots?.g1).toEqual([
      { ref: '11111111-1111-1111-1111-111111111111', path: dir, dev: '100', ino: '200' },
      {
        ref: '22222222-2222-2222-2222-222222222222',
        path: dir,
        dev: '100',
        ino: '200',
        birthtimeNs: '3000',
      },
    ]);
  });

  it('issues picked directory records with optional birthtimeNs while keeping older-reader schema compatible', async () => {
    const picked = path.join(tmpRoot, 'picked-dir');
    fs.mkdirSync(picked, { recursive: true });
    const stat = fs.lstatSync(picked, { bigint: true });

    const ref = await issueGhostPickedDirectory('plugin-a', picked, () => {});
    expect(getGhostPickedDirectory('plugin-a', ref)).toEqual({
      ref,
      path: picked,
      dev: stat.dev.toString(),
      ino: stat.ino.toString(),
      birthtimeNs: stat.birthtimeNs.toString(),
    });

    const persisted = JSON.parse(
      fs.readFileSync(path.join(owner.root, owner.id, 'ghost-pick-grants.json'), 'utf8'),
    ) as { grants: Record<string, string[]>; roots?: Record<string, Array<Record<string, unknown>>> };
    const entry = persisted.roots?.['plugin-a']?.[0];
    expect(entry).toBeDefined();
    expect(typeof entry?.ref === 'string' && /^[a-f0-9-]{36}$/.test(entry.ref)).toBe(true);
    expect(typeof entry?.path === 'string' && persisted.grants['plugin-a']?.includes(normalizeWorkingDirForStorage(entry.path) ?? '')).toBe(true);
    expect(typeof entry?.dev === 'string' && /^-?\d+$/.test(entry.dev)).toBe(true);
    expect(typeof entry?.ino === 'string' && /^-?\d+$/.test(entry.ino)).toBe(true);
    expect(entry?.birthtimeNs).toBe(stat.birthtimeNs.toString());
  });
});
