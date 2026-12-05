/**
 * #14669：新建草稿是全局单条记录，切换项目时 vendor/model 原样沿用，导致本地项目的
 * Claude 选择被带进 SSH 项目（root + 完全访问时首轮即失败）。本 helper 按目标项目最近一条
 * 项目会话恢复引擎/模型/档位/速度；无历史或目标未变时返回 null（保持当前选择）。
 *
 * 目标身份是四元组 workingDir + remoteHostId + deviceLinkDeviceId + agentDeviceId：
 * 只比路径会让 Device Link 电脑上的项目串用同路径的本机历史，破坏 #13024 的按电脑记忆。
 *
 * 最近一条若是插件引擎（acp 等非内置引擎）→ 保持当前选择，**不越过它**去恢复更早的内置引擎：
 * 那会把更早的选择误称为「上次」。插件引擎选择走独立路径。
 *
 * 返回的是四元组，调用方必须走 store 的规范写入（patchVendorPrefs / setEffortForModel /
 * setFastModeForModel）——草稿没有顶层 model/effort/fastMode，页面从 lastByVendor 与
 * 逐模型偏好取值，往顶层塞字段不会生效。
 */
import type { MakerVendor } from '@/lib/ccAgent.types';
import type { Effort } from '@/lib/userPreferences.types';

export interface ProjectEngineHistoryRow {
  workingDir: string | null;
  /** 项目归属根目录;worktree 会话的 workingDir 是 worktree 路径,归属仍看 projectDir。 */
  projectDir?: string | null;
  remoteHostId?: string | null;
  deviceLinkDeviceId?: string | null;
  agentDeviceId?: string | null;
  workspaceKind?: 'project' | 'dialogue';
  agentKind: string;
  model: string;
  /** 历史会话实际使用的来源；与模型成对恢复，避免浅合并留下旧来源造成不可发送组合。 */
  providerId?: string | null;
  effort: Effort;
  fastMode: boolean | 'ultrafast';
  updatedAt: string;
}

export interface ProjectEngineRestorePatch {
  vendor: MakerVendor;
  model: string;
  providerId: string | null;
  effort: Effort;
  fastMode: boolean | 'ultrafast';
}

/** 项目目标的身份维度（草稿当前值与切换目标同口径）。 */
export interface ProjectEngineTarget {
  workingDir: string | null;
  remoteHostId?: string | null;
  deviceLinkDeviceId?: string | null;
  agentDeviceId?: string | null;
}

const RESTORABLE_VENDORS: ReadonlySet<string> = new Set(['cc', 'codex', 'pi']);

function targetKey(value: ProjectEngineTarget): string {
  return [
    value.workingDir,
    value.remoteHostId ?? null,
    value.deviceLinkDeviceId ?? null,
    value.agentDeviceId ?? null,
  ].join('\u0000');
}

export function projectEngineRestorePatch(
  current: ProjectEngineTarget & {
    vendor: MakerVendor; model: string; providerId?: string | null;
    effort: Effort; fastMode: boolean | 'ultrafast';
  },
  target: ProjectEngineTarget,
  history: readonly ProjectEngineHistoryRow[],
): ProjectEngineRestorePatch | null {
  if (target.workingDir == null) return null;
  const wanted = targetKey(target);
  if (wanted === targetKey(current)) return null;
  let latest: ProjectEngineHistoryRow | null = null;
  let latestMs = -Infinity;
  for (const row of history) {
    if (row.workspaceKind === 'dialogue') continue;
    // 按项目归属匹配:worktree 会话的执行 cwd 不是项目根,直接比 workingDir 会漏掉它们。
    const owned: ProjectEngineTarget = { ...row, workingDir: row.projectDir ?? row.workingDir };
    if (targetKey(owned) !== wanted) continue;
    const ms = Date.parse(row.updatedAt);
    if (!Number.isFinite(ms)) continue;
    if (ms > latestMs) {
      latestMs = ms;
      latest = row;
    }
  }
  if (!latest) return null;
  if (!RESTORABLE_VENDORS.has(latest.agentKind)) return null;
  const vendor = latest.agentKind as MakerVendor;
  const providerId = latest.providerId ?? null;
  // 五元组全同才跳过：同引擎同模型但档位/速度/来源不同仍要恢复。
  if (
    vendor === current.vendor
    && latest.model === current.model
    && providerId === (current.providerId ?? null)
    && latest.effort === current.effort
    && latest.fastMode === current.fastMode
  ) return null;
  return { vendor, model: latest.model, providerId, effort: latest.effort, fastMode: latest.fastMode };
}