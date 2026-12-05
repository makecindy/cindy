/**
 * #14669：切换项目目标时按该项目最近会话恢复引擎/模型/档位/速度，而非沿用全局草稿选择。
 * 真实入口：NewMakerDraftRoute.applyDraftTarget 用本 helper 的结果走 store 的规范写入
 * （patchVendorPrefs / setEffortForModel / setFastModeForModel），不是往草稿顶层塞字段。
 * 最小失败输入：本地项目草稿 vendor=cc，切到 SSH 项目（历史会话 vendor=pi）→ 期望恢复 pi。
 */
import { describe, expect, it } from 'vitest';

import { projectEngineRestorePatch } from '../newMakerDraftProjectEngine';

const row = (over: Partial<Parameters<typeof projectEngineRestorePatch>[2][number]> = {}) => ({
  workingDir: '/root/projects/demo',
  remoteHostId: 'wsl-ubuntu',
  workspaceKind: 'project' as const,
  agentKind: 'pi',
  model: 'gpt-6.1-sol',
  effort: 'high' as const,
  fastMode: false as const,
  updatedAt: '2026-12-01T09:29:00.000Z',
  ...over,
});

const current = {
  vendor: 'cc' as const,
  model: 'claude-opus-5-5',
  effort: 'medium' as const,
  fastMode: false as const,
  workingDir: '/Users/me/local',
  remoteHostId: null,
  deviceLinkDeviceId: null,
  agentDeviceId: null,
};

const target = { workingDir: '/root/projects/demo', remoteHostId: 'wsl-ubuntu' };

describe('projectEngineRestorePatch (#14669)', () => {
  it('切到 SSH 项目时恢复该项目最近会话的引擎与模型', () => {
    expect(projectEngineRestorePatch(current, target, [row()]))
      .toEqual({ vendor: 'pi', model: 'gpt-6.1-sol', providerId: null, effort: 'high', fastMode: false });
  });

  it('取最近一条会话（updatedAt 最大）', () => {
    const patch = projectEngineRestorePatch(current, target, [
      row(),
      row({ agentKind: 'codex', model: 'gpt-6.2-sol', updatedAt: '2026-12-02T09:35:00.000Z' }),
    ]);
    expect(patch?.vendor).toBe('codex');
    expect(patch?.model).toBe('gpt-6.2-sol');
  });

  it('同项目内切换（目标与当前一致）不产生恢复补丁', () => {
    expect(projectEngineRestorePatch(
      { ...current, workingDir: '/root/projects/demo', remoteHostId: 'wsl-ubuntu' },
      target,
      [row()],
    )).toBeNull();
  });

  it('无历史会话时保持当前选择（null）', () => {
    expect(projectEngineRestorePatch(current, target, [])).toBeNull();
  });

  it('对话会话不参与项目引擎恢复', () => {
    expect(projectEngineRestorePatch(current, target, [row({ workspaceKind: 'dialogue' })])).toBeNull();
  });

  it('不同 remoteHostId 的同路径会话不串项目', () => {
    expect(projectEngineRestorePatch(
      current,
      { workingDir: '/root/projects/demo', remoteHostId: 'other-host' },
      [row()],
    )).toBeNull();
  });

  it('acp 历史不恢复（插件引擎选择走独立路径）', () => {
    expect(projectEngineRestorePatch(current, target, [row({ agentKind: 'acp' })])).toBeNull();
  });

  it('目标为对话（workingDir null）不恢复', () => {
    expect(projectEngineRestorePatch(current, { workingDir: null, remoteHostId: null }, [row()])).toBeNull();
  });

  // 维护者评审（#15025）指出的三个缺口，逐条回归：

  it('引擎与模型相同但档位/速度不同时仍然恢复（不因同引擎同模型早退）', () => {
    const sameEngine = { ...current, vendor: 'pi' as const, model: 'gpt-6.1-sol', effort: 'low' as const, fastMode: false as const };
    expect(projectEngineRestorePatch(sameEngine, target, [row({ effort: 'high', fastMode: 'ultrafast' })]))
      .toEqual({ vendor: 'pi', model: 'gpt-6.1-sol', providerId: null, effort: 'high', fastMode: 'ultrafast' });
  });

  it('四元组完全一致时不产生补丁（避免无意义写入）', () => {
    const same = { ...current, vendor: 'pi' as const, model: 'gpt-6.1-sol', effort: 'high' as const, fastMode: false as const };
    expect(projectEngineRestorePatch(same, target, [row()])).toBeNull();
  });

  it('最近一条是插件引擎（acp）时保持当前选择，不越过它去恢复更早的引擎', () => {
    expect(projectEngineRestorePatch(current, target, [
      row(),
      row({ agentKind: 'acp', model: 'plugin-x', updatedAt: '2026-12-02T10:00:00.000Z' }),
    ])).toBeNull();
  });

  it('同路径但 Device Link 电脑不同的会话不串用本机历史（#13024 按电脑记忆）', () => {
    expect(projectEngineRestorePatch(
      current,
      { workingDir: '/root/projects/demo', remoteHostId: null, deviceLinkDeviceId: 'device-a' },
      [row({ remoteHostId: null })],
    )).toBeNull();
    expect(projectEngineRestorePatch(
      { ...current, deviceLinkDeviceId: 'device-a' },
      { workingDir: '/root/projects/demo', remoteHostId: null, deviceLinkDeviceId: 'device-b' },
      [row({ remoteHostId: null, deviceLinkDeviceId: 'device-a' })],
    )).toBeNull();
  });

  it('同一 Device Link 电脑上的历史照常恢复', () => {
    expect(projectEngineRestorePatch(
      { ...current, deviceLinkDeviceId: 'device-a' },
      { workingDir: '/root/projects/demo', remoteHostId: null, deviceLinkDeviceId: 'device-a' },
      [row({ remoteHostId: null, deviceLinkDeviceId: 'device-a' })],
    )).toEqual({ vendor: 'pi', model: 'gpt-6.1-sol', providerId: null, effort: 'high', fastMode: false });
  });

  it('Agent 在另一台电脑（agentDeviceId）也算不同目标，不串用本机历史', () => {
    expect(projectEngineRestorePatch(
      current,
      { workingDir: '/root/projects/demo', remoteHostId: null, agentDeviceId: 'agent-b' },
      [row({ remoteHostId: null })],
    )).toBeNull();
  });

  it('worktree 会话按项目归属(projectDir)匹配,不因执行 cwd 是 worktree 路径而漏掉', () => {
    expect(projectEngineRestorePatch(current, target, [
      row({ workingDir: '/root/projects/demo/.worktrees/feat-x', projectDir: '/root/projects/demo' }),
    ])).toEqual({ vendor: 'pi', model: 'gpt-6.1-sol', providerId: null, effort: 'high', fastMode: false });
  });
});
