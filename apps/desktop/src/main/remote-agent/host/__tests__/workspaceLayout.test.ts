import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LEGACY_WORKSPACE_SEGMENTS, namedWorkspaceSegments, newWorkspaceSegments, twinWorkspaceDir } from '../../workspaceNames';
import { createWorkspaceLayoutStore } from '../workspaceLayout';

const CONTROLLER_KEY = '0123456789abcdef';
let root: string;

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-workspace-layout-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('workspace directory names', () => {
  it('differ between computers, stay fixed for one computer and are always shorter than the original path', () => {
    const original = LEGACY_WORKSPACE_SEGMENTS.join('/');
    const seen = new Set<string>();
    for (let computer = 0; computer < 1_000; computer += 1) {
      const key = computer.toString(16).padStart(16, '0');
      const segments = namedWorkspaceSegments(key);
      expect(namedWorkspaceSegments(key)).toEqual(segments);
      expect(segments.every((segment) => /^[a-z][a-z0-9]$/.test(segment) && !/[aeioulp]/.test(segment))).toBe(true);
      expect(segments.filter((segment) => ['js', 'ts', 'db', 'cs', 'h5', 's3', 'v2', 'v3'].includes(segment))).toEqual([]);
      for (let up = 0; up < segments.length; up += 1) {
        expect(segments.slice(0, segments.length - up).join('/').length)
          .toBeLessThan(LEGACY_WORKSPACE_SEGMENTS.slice(up).join('/').length);
      }
      seen.add(segments.join('/'));
    }
    expect(seen.size).toBe(1_000);
    expect(original).toBe(Array.from({ length: 24 }, () => 'p').join('/'));
    expect(namedWorkspaceSegments(CONTROLLER_KEY).join('/')).toBe('vn/xw/h7/z5/c7/h4/q6/g9/hf/h3/c8/g2/w6/tr/g3');
  });

  it('keep the original directory for projects nested too deeply for the new one', () => {
    const nested = (levels: number) => Array.from({ length: levels }, () => 'd');
    for (const [workingDir, platform] of [['E:\\Cindy\\cindy', 'win32'], ['/Users/me/proj', 'darwin'], [`/${nested(13).join('/')}`, 'linux']] as const) {
      expect(newWorkspaceSegments(CONTROLLER_KEY, workingDir, platform)).toEqual(namedWorkspaceSegments(CONTROLLER_KEY));
    }
    expect(newWorkspaceSegments(CONTROLLER_KEY, `/${nested(14).join('/')}`, 'linux')).toBe(LEGACY_WORKSPACE_SEGMENTS);
    expect(newWorkspaceSegments(CONTROLLER_KEY, `C:\\${nested(40).join('\\')}`, 'win32')).toBe(LEGACY_WORKSPACE_SEGMENTS);
  });

  it.each(['/runs', 'C:\\runs'])('and the original directory point at each other when reported from %s', (runs) => {
    const native = runs.startsWith('C:') ? path.win32 : path.posix;
    const mirrorRoot = native.join(runs, 'workspaces', CONTROLLER_KEY, 'session', 'fs');
    const legacy = native.join(mirrorRoot, 'workspace', ...LEGACY_WORKSPACE_SEGMENTS);
    const named = native.join(mirrorRoot, 'workspace', ...namedWorkspaceSegments(CONTROLLER_KEY));
    expect(twinWorkspaceDir(legacy, mirrorRoot)).toBe(named.replaceAll('\\', '/'));
    expect(twinWorkspaceDir(named, mirrorRoot)).toBe(legacy.replaceAll('\\', '/'));
    expect(twinWorkspaceDir(native.join(mirrorRoot, 'workspace', 'other'), mirrorRoot)).toBeNull();
    const unknown = native.join(runs, 'session', 'fs');
    expect(twinWorkspaceDir(native.join(unknown, 'workspace', ...LEGACY_WORKSPACE_SEGMENTS), unknown)).toBeNull();
  });
});

describe('workspace layout records', () => {
  const segments = namedWorkspaceSegments(CONTROLLER_KEY);

  it('survive a restart, while unrecorded and damaged sessions keep the original layout', async () => {
    const warn = vi.fn();
    const store = createWorkspaceLayoutStore(root, warn);
    await store.record('scope', ['native-new', '<pending>', undefined], segments);
    await store.record('scope', ['native-old'], LEGACY_WORKSPACE_SEGMENTS);
    expect(fs.readdirSync(path.join(root, 'scope'))).toHaveLength(1);

    const restarted = createWorkspaceLayoutStore(root, warn);
    expect(await restarted.read('scope', 'native-new')).toEqual(segments);
    expect(await restarted.read('scope', 'native-old')).toBe(LEGACY_WORKSPACE_SEGMENTS);
    expect(await restarted.read('other', 'native-new')).toBe(LEGACY_WORKSPACE_SEGMENTS);
    expect(warn).not.toHaveBeenCalled();

    const [file] = fs.readdirSync(path.join(root, 'scope'));
    for (const damaged of ['{', JSON.stringify({ segments: segments.map(() => '..') })]) {
      fs.writeFileSync(path.join(root, 'scope', file), damaged);
      expect(await createWorkspaceLayoutStore(root, warn).read('scope', 'native-new')).toBe(LEGACY_WORKSPACE_SEGMENTS);
    }
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('retries a failed save and still answers from memory meanwhile', async () => {
    const warn = vi.fn();
    const blocked = path.join(root, 'blocked');
    fs.writeFileSync(blocked, '');
    const store = createWorkspaceLayoutStore(blocked, warn);
    await store.record('scope', ['native'], segments);
    expect(warn).toHaveBeenCalledOnce();
    expect(await store.read('scope', 'native')).toBe(segments);
    fs.rmSync(blocked);
    await store.record('scope', ['native'], segments);
    expect(await createWorkspaceLayoutStore(blocked, warn).read('scope', 'native')).toEqual(segments);
  });

  it('are removed with the shared user they belong to', async () => {
    const store = createWorkspaceLayoutStore(root, vi.fn());
    await store.record('scope', ['native'], segments);
    fs.rmSync(store.forget('scope'), { recursive: true });
    expect(await store.read('scope', 'native')).toBe(LEGACY_WORKSPACE_SEGMENTS);
  });
});
