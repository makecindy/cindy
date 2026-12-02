/**
 * #14669：新建草稿是全局单条记录，切换项目时 vendor/model 原样沿用，导致本地项目的
 * Claude 选择被带进 SSH 项目（root + 完全访问时首轮即失败）。本 helper 按目标项目
 * （workingDir + remoteHostId）最近一条项目会话恢复引擎/模型/档位/速度；无历史或
 * 目标未变时返回 null（保持当前选择）。acp 历史不恢复（插件引擎选择走独立路径）。
 */
import type { MakerVendor } from '@/lib/ccAgent.types';
import type { Effort } from '@/lib/userPreferences.types';

export interface ProjectEngineHistoryRow {
  workingDir: string | null;
  remoteHostId?: string | null;
  workspaceKind?: 'project' | 'dialogue';
  agentKind: string;
  model: string;
  effort: Effort;
  fastMode: boolean | 'ultrafast';
  updatedAt: string;
}

export interface ProjectEngineRestorePatch {
  vendor: MakerVendor;
  model: string;
  effort: Effort;
  fastMode: boolean | 'ultrafast';
}

const RESTORABLE_VENDORS: ReadonlySet<string> = new Set(['cc', 'codex', 'pi']);

export function projectEngineRestorePatch(
  current: { vendor: MakerVendor; model: string; workingDir: string | null; remoteHostId: string | null },
  target: { workingDir: string | null; remoteHostId: string | null },
  history: readonly ProjectEngineHistoryRow[],
): ProjectEngineRestorePatch | null {
  if (target.workingDir == null) return null;
  const targetHost = target.remoteHostId ?? null;
  if (target.workingDir === current.workingDir && targetHost === (current.remoteHostId ?? null)) return null;
  let latest: ProjectEngineHistoryRow | null = null;
  let latestMs = -Infinity;
  for (const row of history) {
    if (row.workspaceKind === 'dialogue') continue;
    if (row.workingDir !== target.workingDir) continue;
    if ((row.remoteHostId ?? null) !== targetHost) continue;
    if (!RESTORABLE_VENDORS.has(row.agentKind)) continue;
    const ms = Date.parse(row.updatedAt);
    if (!Number.isFinite(ms)) continue;
    if (ms > latestMs) {
      latestMs = ms;
      latest = row;
    }
  }
  if (!latest) return null;
  const vendor = latest.agentKind as MakerVendor;
  if (vendor === current.vendor && latest.model === current.model) return null;
  return { vendor, model: latest.model, effort: latest.effort, fastMode: latest.fastMode };
}