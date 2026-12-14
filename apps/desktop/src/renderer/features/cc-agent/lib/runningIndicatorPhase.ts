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
  | 'done'
  | 'background';

interface RunningIndicatorPhaseInput {
  status: string;
  workflowWaiting?: boolean;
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
  ['waiting for background tool', 'background'],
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
  if (backgroundTasksRunning) return 'background';
  if (workflowWaiting) return 'waiting';
  const normalized = normalize(status);
  if (normalized.startsWith('compact')) return 'compacting';
  const known = STATIC_PHASES.get(normalized);
  if (known) return known;
  if (
    normalized.startsWith('waiting for background tool:')
    || /^waiting for \d+ background tools:/.test(normalized)
  ) {
    return 'background';
  }
  if (/ running$/.test(normalized) || normalized.startsWith('running ')) return 'tool';
  return 'thinking';
}
