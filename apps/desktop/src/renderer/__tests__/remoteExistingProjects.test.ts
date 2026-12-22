import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import {
  recentProjectsSnapshot,
  recentWorkdirsToProjects,
  sshExistingProjects,
  loadDeviceLinkExistingProjects,
  removeDeviceLinkExistingProject,
} from '@/components/new-chat/remoteExistingProjects';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';

const sess = (partial: Partial<Session>): Session =>
  ({
    id: 's',
    workspaceKind: 'project',
    workingDir: null,
    remoteHostId: null,
    ...partial,
  }) as unknown as Session;

describe('recentWorkdirsToProjects', () => {
  it('保序映射,basename 唯一时取 basename', () => {
    const out = recentWorkdirsToProjects([
      { path: '/Users/me/projects/alpha', lastUsedAt: '2026-06-15T00:00:00.000Z' },
      { path: '/Users/me/work/beta', lastUsedAt: '2026-06-14T00:00:00.000Z' },
    ]);
    expect(out).toEqual([
      { path: '/Users/me/projects/alpha', name: 'alpha' },
      { path: '/Users/me/work/beta', name: 'beta' },
    ]);
  });

  it('同 basename 碰撞时升级到多段名消歧', () => {
    const out = recentWorkdirsToProjects([
      { path: '/a/repo', lastUsedAt: '2026-06-15T00:00:00.000Z' },
      { path: '/b/repo', lastUsedAt: '2026-06-14T00:00:00.000Z' },
    ]);
    expect(out.map((p) => p.name)).toEqual(['a/repo', 'b/repo']);
  });

  it('Windows 反斜杠路径也能正确取名', () => {
    const out = recentWorkdirsToProjects([
      { path: 'C:\\Users\\me\\proj', lastUsedAt: '2026-06-15T00:00:00.000Z' },
    ]);
    expect(out[0]).toEqual({ path: 'C:\\Users\\me\\proj', name: 'proj' });
  });

  it('保留被控端目录存在性,供项目选择器提示已迁移目录', () => {
    const out = recentWorkdirsToProjects([
      {
        path: '/remote/missing',
        lastUsedAt: '2026-06-15T00:00:00.000Z',
        exists: false,
      },
    ]);
    expect(out[0]).toEqual({ path: '/remote/missing', name: 'missing', exists: false });
  });

  it('空列表 → 空数组', () => {
    expect(recentWorkdirsToProjects([])).toEqual([]);
  });
});

describe('sshExistingProjects', () => {
  it('只取该 host 的 project 会话,workingDir 去重', () => {
    const sessions = [
      sess({ remoteHostId: 'h1', workingDir: '/srv/app' }),
      sess({ remoteHostId: 'h1', workingDir: '/srv/app' }),
      sess({ remoteHostId: 'h1', workingDir: '/srv/api' }),
      sess({ remoteHostId: 'h2', workingDir: '/srv/other' }),
      sess({ remoteHostId: null, workingDir: '/local/x' }),
      sess({ remoteHostId: 'h1', workspaceKind: 'dialogue', workingDir: '/srv/chat' }),
      sess({ remoteHostId: 'h1', workingDir: null }),
      sess({ remoteHostId: 'h1', workingDir: '   ' }),
    ];
    const out = sshExistingProjects(sessions, 'h1');
    expect(out).toEqual([
      { path: '/srv/app', name: 'app' },
      { path: '/srv/api', name: 'api' },
    ]);
  });

  it('device-link 会话(无 remoteHostId)不混入 SSH 列表', () => {
    const sessions = [
      sess({ remoteHostId: null, deviceLinkDeviceId: 'dev-1', workingDir: '/dl/proj' }),
    ];
    expect(sshExistingProjects(sessions, 'h1')).toEqual([]);
  });

  it('无匹配 → 空数组', () => {
    expect(sshExistingProjects([], 'h1')).toEqual([]);
  });
});

describe('loadDeviceLinkExistingProjects', () => {
  const invoke = vi.fn();

  beforeEach(() => {
    invoke.mockReset();
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('命中 channel local-db:recent-workdirs:list + 空 args + 正确 deviceId,并映射 rows', async () => {
    invoke.mockResolvedValue([
      { path: '/remote/app', lastUsedAt: '2026-06-15T00:00:00.000Z' },
      { path: '/remote/lib', lastUsedAt: '2026-06-14T00:00:00.000Z' },
    ]);
    const out = await loadDeviceLinkExistingProjects('dev-1');
    expect(invoke).toHaveBeenCalledWith('dev-1', 'local-db:recent-workdirs:list', []);
    expect(out).toEqual([
      { path: '/remote/app', name: 'app' },
      { path: '/remote/lib', name: 'lib' },
    ]);
  });

  it('被控端返回 null/undefined → 协议错误，不能伪装成权威空列表', async () => {
    invoke.mockResolvedValue(null);
    await expect(loadDeviceLinkExistingProjects('dev-1')).rejects.toThrow(
      'Invalid recent workdirs response',
    );
  });

  it.each([
    ['缺少 path', [{ lastUsedAt: '2026-06-15T00:00:00.000Z' }]],
    ['空 path', [{ path: '', lastUsedAt: '2026-06-15T00:00:00.000Z' }]],
    ['lastUsedAt 不是字符串', [{ path: '/remote/app', lastUsedAt: 42 }]],
    [
      'exists 不是布尔值',
      [{ path: '/remote/app', lastUsedAt: '2026-06-15T00:00:00.000Z', exists: null }],
    ],
    [
      '混入畸形元素',
      [
        { path: '/remote/app', lastUsedAt: '2026-06-15T00:00:00.000Z' },
        { path: '/remote/bad', lastUsedAt: 42 },
      ],
    ],
  ])('数组元素%s → 整份响应进入协议错误', async (_label, rows) => {
    invoke.mockResolvedValue(rows);
    await expect(loadDeviceLinkExistingProjects('dev-1')).rejects.toThrow(
      'Invalid recent workdirs response',
    );
  });

  it('从被控端最近项目列表移除路径,不调用本机 recent-workdirs API', async () => {
    invoke.mockResolvedValue({ deleted: true });
    await removeDeviceLinkExistingProject('dev-1', '/remote/app');
    expect(invoke).toHaveBeenCalledWith('dev-1', 'local-db:recent-workdirs:remove', [
      { path: '/remote/app' },
    ]);
  });

  it('seeds recentProjectsSnapshot synchronously from bootstrapped remoteProjectsStore workdirs', () => {
    remoteProjectsStore.setDeviceSessions('dev-seeded', 'Seeded Mac', []);
    remoteProjectsStore.setRecentWorkdirs('dev-seeded', [
      { path: '/remote/seeded-app', lastUsedAt: '2026-12-12T00:00:00.000Z', exists: true },
    ]);
    try {
      expect(recentProjectsSnapshot('dev-seeded').rows).toEqual([
        { path: '/remote/seeded-app', name: 'seeded-app', exists: true },
      ]);
    } finally {
      remoteProjectsStore.removeDevice('dev-seeded');
    }
  });
});
