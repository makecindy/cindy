/**
 * runningIndicatorPhase — 把运行状态栏的原始 status 归到少数几个「动画阶段」。
 *
 * 服务于运行状态栏的状态动画(闪光 / 光球 / 像素猫)：同一阶段内动画保持连续，
 * 阶段变化才换动作，避免逐条工具进度文案把动画切得一闪一闪。
 * 文案本身仍由 localizeAgentStatus 负责，这里不参与显示文字。
 *
 * status 是 translator 写入的英文原文（见 localizeAgentStatus 的 STATUS_KEYS）；
 * 未识别的文案（开场问候、反馈提示等）按「思考」处理——它们都出现在开始干活之前。
 */

export type RunningIndicatorPhase =
  | 'thinking'
  | 'writing'
  | 'tool'
  | 'searching'
  | 'editing'
  | 'image'
  | 'delegating'
  | 'compacting'
  | 'waiting'
  /** 本轮已完成:由状态栏在 Done 时直接给出,不从 status 文案推断(见 RunningStatusBar)。 */
  | 'done'
  | 'background';

interface RunningIndicatorPhaseInput {
  status: string;
  /** 本机 Workflow 正在等待（状态栏显示 workflowStatus）。 */
  workflowWaiting?: boolean;
  /** turn 已结束但后台子任务仍在运行。 */
  backgroundTasksRunning?: boolean;
}

const STATIC_PHASES = new Map<string, RunningIndicatorPhase>([
  ['thinking', 'thinking'],
  ['generating', 'writing'],
  ['editing files', 'editing'],
  ['searching web', 'searching'],
  ['generating image', 'image'],
  ['spawning agent', 'delegating'],
  ['waiting for remote response', 'waiting'],
  ['waiting on approval', 'waiting'],
  ['waiting on input', 'waiting'],
  ['just wait', 'waiting'],
  ['working', 'tool'],
  ['running', 'tool'],
]);

function normalize(status: string): string {
  return status.trim().replace(/(?:\.{3}|…)$/, '').trim().toLowerCase();
}

export function resolveRunningIndicatorPhase({
  status,
  workflowWaiting = false,
  backgroundTasksRunning = false,
}: RunningIndicatorPhaseInput): RunningIndicatorPhase {
  // 与状态栏图标同序：后台子任务优先于残留的 compact 文案（见 RunningStatusBar）。
  if (backgroundTasksRunning) return 'background';
  if (workflowWaiting) return 'waiting';
  const normalized = normalize(status);
  if (normalized.startsWith('compact')) return 'compacting';
  const known = STATIC_PHASES.get(normalized);
  if (known) return known;
  // 工具进度文案：Claude 系为 `<tool> running…`，Pi 为 `Running <tool>…`。
  if (/ running$/.test(normalized) || normalized.startsWith('running ')) return 'tool';
  return 'thinking';
}
