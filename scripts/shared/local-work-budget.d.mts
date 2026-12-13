export function isWorkBudgetCI(env?: NodeJS.ProcessEnv): boolean;

export function localWorkCapacity(options?: {
  cores?: number;
  memory?: number;
  free?: number;
  load?: number;
}): number;

export function acquireLocalWorkBudget(options: {
  label: string;
  requested: number;
  interactive?: boolean;
  signal?: AbortSignal;
  onWait?: (label: string) => void;
  env?: NodeJS.ProcessEnv;
  lockDir?: string;
  capacity?: () => number;
}): Promise<{ workers: number; release: () => Promise<void> }>;
