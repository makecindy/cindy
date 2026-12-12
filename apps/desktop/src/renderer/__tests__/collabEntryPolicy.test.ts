import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { resolveCollabEntryPolicy } from '@/features/cc-agent/collabEntryPolicy';

const R = resolve(__dirname, '..');
const read = (rel: string) => readFileSync(resolve(R, rel), 'utf8').replace(/\r\n/g, '\n');

describe('resolveCollabEntryPolicy 五类场景', () => {
  it('本地项目:可挂入口,查本机项目级', () => {
    expect(
      resolveCollabEntryPolicy({ workspaceKind: 'project', workingDir: '/Users/me/proj' }),
    ).toEqual({ eligible: true, skipProjectQuery: false });
  });

  it('SSH 远端项目:可挂入口,但跳过项目级(远端路径在本机查无意义)', () => {
    const scope = resolveCollabEntryPolicy({
      workspaceKind: 'project',
      workingDir: '/home/me/proj',
      remoteHostId: 'host-1',
    });
    expect(scope.eligible).toBe(true);
    expect(scope.skipProjectQuery).toBe(true);
    expect(scope.policyDeviceId).toBeUndefined();
  });

  it('device-link 项目:可挂入口,项目级查询隧道到被控设备', () => {
    const scope = resolveCollabEntryPolicy({
      workspaceKind: 'project',
      workingDir: '/Users/other/proj',
      deviceLinkDeviceId: 'dev-1',
    });
    expect(scope.eligible).toBe(true);
    expect(scope.policyDeviceId).toBe('dev-1');
    expect(scope.skipProjectQuery).toBe(false);
  });

  it('对话模式:可挂入口;已有目录交给 Main 区分托管目录与显式真实目录', () => {
    expect(
      resolveCollabEntryPolicy({
        workspaceKind: 'dialogue',
        workingDir: '/Users/me/Library/.../dialogues/2026-07-31/s1',
      }),
    ).toEqual({ eligible: true, skipProjectQuery: false });
    expect(
      resolveCollabEntryPolicy({ workspaceKind: 'dialogue', workingDir: null }),
    ).toEqual({ eligible: true, skipProjectQuery: true });
  });

  it('项目模式仍要求有效目录', () => {
    expect(
      resolveCollabEntryPolicy({ workspaceKind: 'project', workingDir: null }).eligible,
    ).toBe(false);
    expect(
      resolveCollabEntryPolicy({ workspaceKind: 'project', workingDir: '   ' }).eligible,
    ).toBe(false);
  });

  it('device-link 对话草稿:隧道到被控设备,并只查它的用户/全局级', () => {
    expect(
      resolveCollabEntryPolicy({
        workspaceKind: 'dialogue',
        workingDir: null,
        deviceLinkDeviceId: 'dev-1',
      }),
    ).toEqual({ eligible: true, policyDeviceId: 'dev-1', skipProjectQuery: true });
  });

  it('device-link 已创建对话:把目录隧道到被控端查询', () => {
    expect(
      resolveCollabEntryPolicy({
        workspaceKind: 'dialogue',
        workingDir: '/Users/other/dialogues/2026-08-02/session-1',
        deviceLinkDeviceId: 'dev-1',
      }),
    ).toEqual({ eligible: true, policyDeviceId: 'dev-1', skipProjectQuery: false });
  });

  it('Orca Worker 子会话:不挂入口(worker 自己不能再开协同)', () => {
    expect(
      resolveCollabEntryPolicy({
        workspaceKind: 'project',
        workingDir: '/Users/me/proj',
        orcaRole: 'worker',
      }).eligible,
    ).toBe(false);
    expect(
      resolveCollabEntryPolicy({
        workspaceKind: 'dialogue',
        workingDir: '/app-managed/dialogues/2026-08-02/worker-1',
        orcaRole: 'worker',
      }).eligible,
    ).toBe(false);
  });

  it('另一台电脑派来的远端 Worker:同样不挂入口', () => {
    expect(
      resolveCollabEntryPolicy({
        workspaceKind: 'project',
        workingDir: '/Users/me/Interviews',
        orcaRemoteWorker: true,
      }).eligible,
    ).toBe(false);
  });

  it('Orca Lead 会话本身仍 eligible(ON 态的 pill 要能渲染成关闭按钮)', () => {
    expect(
      resolveCollabEntryPolicy({
        workspaceKind: 'project',
        workingDir: '/Users/me/proj',
        orcaRole: 'lead',
      }).eligible,
    ).toBe(true);
  });

  it('被控设备上的 SSH 远端项目:两个维度同时成立,不是二选一', () => {
    const scope = resolveCollabEntryPolicy({
      workspaceKind: 'project',
      workingDir: '/home/me/proj',
      remoteHostId: 'host-1',
      deviceLinkDeviceId: 'dev-1',
    });
    expect(scope).toEqual({ eligible: true, policyDeviceId: 'dev-1', skipProjectQuery: true });
  });

  it('空串 deviceId / remoteHostId 当作没有(不产生 policyDeviceId 与 skip)', () => {
    expect(
      resolveCollabEntryPolicy({
        workspaceKind: 'project',
        workingDir: '/Users/me/proj',
        deviceLinkDeviceId: '',
        remoteHostId: '',
      }),
    ).toEqual({ eligible: true, skipProjectQuery: false });
  });
});

describe('drift 守卫:两个入口共用同一份判定', () => {
  it('草稿路由与会话视图都调 resolveCollabEntryPolicy,不再各自内联判据', () => {
    for (const f of [
      'features/cc-agent/NewMakerDraftRoute.tsx',
      'features/cc-agent/CCAgentSessionView.tsx',
    ]) {
      const src = read(f);
      expect(src, f).toContain('resolveCollabEntryPolicy({');
      expect(src, f).toContain('collabEntry.eligible');
      expect(src, f).toContain('workspaceKind: collabWorkspaceKind');
      expect(src, f).not.toContain('effectiveDeviceLinkDeviceId == null');
      expect(src, f).not.toContain("orcaRole !== 'worker'");
    }
  });

  it('两个入口的项目级查询都按 collabEntry 的归属传参(不再写死本机)', () => {
    for (const f of [
      'features/cc-agent/NewMakerDraftRoute.tsx',
      'features/cc-agent/CCAgentSessionView.tsx',
    ]) {
      const src = read(f);
      expect(src, f).toContain('skipQuery: collabEntry.skipProjectQuery');
      expect(src, f).toContain('deviceId: collabEntry.policyDeviceId ?? null');
    }
  });
});
