/**
 * #14669：切换项目目标时按该项目最近会话恢复引擎/模型，而非沿用全局草稿选择。
 * 真实入口：NewMakerDraftRoute.applyDraftTarget 在 patchDraft 目标字段时合并本 helper 的恢复补丁。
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
  workingDir: '/Users/me/local',
  remoteHostId: null,
};

describe('projectEngineRestorePatch (#14669)', () => {
  it('切到 SSH 项目时恢复该项目最近会话的引擎与模型', () => {
    const patch = projectEngineRestorePatch(
      current,
      { workingDir: '/root/projects/demo', remoteHostId: 'wsl-ubuntu' },
      [row()],
    );
    expect(patch).toEqual({ vendor: 'pi', model: 'gpt-6.1-sol', effort: 'high', fastMode: false });
  });

  it('取最近一条会话（updatedAt 最大）', () => {
    const patch = projectEngineRestorePatch(
      current,
      { workingDir: '/root/projects/demo', remoteHostId: 'wsl-ubuntu' },
      [row(), row({ agentKind: 'codex', model: 'gpt-6.2-sol', updatedAt: '2026-12-02T09:35:00.000Z' })],
    );
    expect(patch?.vendor).toBe('codex');
    expect(patch?.model).toBe('gpt-6.2-sol');
  });

  it('同项目内切换（目标与当前一致）不产生恢复补丁', () => {
    expect(projectEngineRestorePatch(
      { ...current, workingDir: '/root/projects/demo', remoteHostId: 'wsl-ubuntu' },
      { workingDir: '/root/projects/demo', remoteHostId: 'wsl-ubuntu' },
      [row()],
    )).toBeNull();
  });

  it('无历史会话时保持当前选择（null）', () => {
    expect(projectEngineRestorePatch(current, { workingDir: '/root/projects/demo', remoteHostId: 'wsl-ubuntu' }, [])).toBeNull();
  });

  it('对话会话不参与项目引擎恢复', () => {
    expect(projectEngineRestorePatch(
      current,
      { workingDir: '/root/projects/demo', remoteHostId: 'wsl-ubuntu' },
      [row({ workspaceKind: 'dialogue' })],
    )).toBeNull();
  });

  it('不同 remoteHostId 的同路径会话不串项目', () => {
    expect(projectEngineRestorePatch(
      current,
      { workingDir: '/root/projects/demo', remoteHostId: 'other-host' },
      [row()],
    )).toBeNull();
  });

  it('acp 历史不恢复（插件引擎选择走独立路径）', () => {
    expect(projectEngineRestorePatch(
      current,
      { workingDir: '/root/projects/demo', remoteHostId: 'wsl-ubuntu' },
      [row({ agentKind: 'acp' })],
    )).toBeNull();
  });

  it('目标为对话（workingDir null）不恢复', () => {
    expect(projectEngineRestorePatch(current, { workingDir: null, remoteHostId: null }, [row()])).toBeNull();
  });
});