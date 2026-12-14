import type { CindyMakeBuildDiagnostic } from './cindyMakeBuildDiagnostic.js';

export const CINDY_MAKE_SESSION_SOURCE = 'cindy-make' as const;

export const CINDY_MAKE_VENDOR_OPTION_KEY = 'cindyMakeSession' as const;

export const CINDY_MAKE_MCP_SERVER_NAME = 'cindy_make' as const;
export const CINDY_MAKE_REPORT_COMPLETE_TOOL = 'report_complete' as const;

export function isCindyMakeVendorOptions(
  vendorOptions: Readonly<Record<string, unknown>> | undefined | null,
): boolean {
  return vendorOptions?.[CINDY_MAKE_VENDOR_OPTION_KEY] === true;
}

export interface CindyMakeCompletionMeta {
  reportedAt: number;
  continuedAt?: number;
  test?: CindyMakeTestState;
  personal?: CindyMakePersonalBuildState;
  lastAction?: 'test' | 'build';
  changedFiles?: number;
  commit?: string;
  tree?: string;
  baseTree?: string;
  branch?: string;
}

export interface CindyMakeTestState {
  status: 'starting' | 'ready' | 'failed' | 'stopped';
  step?: CindyMakeTestStep;
  error?:
    | 'unavailable'
    | 'changed'
    | 'environment'
    | 'launchFailed'
    | 'timeout'
    | 'interrupted'
    | 'stopFailed';
}

export type CindyMakeTestStep =
  'waiting' | 'environment' | 'workspace' | 'stopping' | 'dependencies' | 'assets' | 'launching';

export interface CindyMakePersonalBuildState {
  status:
    | 'waiting'
    | 'syncing'
    | 'checking'
    | 'merging'
    | 'packaging'
    | 'publishing'
    | 'ready'
    | 'failed';
  mergeSessionId?: string;
  preparationStep?: 'environment' | 'original';
  syncLatestSource?: boolean;
  mergeStep?: 'conflicts' | 'cleanup';
  checkStep?: 'dependencies' | 'tests' | 'types';
  logs?: CindyMakeBuildLogEntry[];
  outputLine?: string;
  diagnostic?: CindyMakeBuildDiagnostic;
  stopping?: boolean;
  startedAt?: number;
  commit?: string;
  tree?: string;
  artifactDirectory?: string;
  artifactName?: string;
  sha256?: string;
  versionId?: string;
  includedFeatures?: Array<{ runId: string; operationId: string }>;
  generatedAt?: number;
  buildId?: string;
  error?:
    | 'unavailable'
    | 'changed'
    | 'environment'
    | 'missingShell'
    | 'sourceSyncFailed'
    | 'checksFailed'
    | 'conflict'
    | 'baselineChanged'
    | 'buildFailed'
    | 'cancelled'
    | 'cleanupFailed'
    | 'interrupted';
}

export type CindyMakeBuildLogStep =
  | 'environment'
  | 'original'
  | 'syncing'
  | 'merging'
  | 'resolving-conflicts'
  | 'cleaning-merge'
  | 'checking-dependencies'
  | 'checking-tests'
  | 'checking-types'
  | 'packaging'
  | 'publishing'
  | 'ready'
  | 'failed'
  | 'cancelled';

export interface CindyMakeBuildLogEntry {
  step: CindyMakeBuildLogStep;
  at: number;
}

const CINDY_MAKE_BUILD_LOG_STEPS = new Set<CindyMakeBuildLogStep>([
  'environment',
  'original',
  'syncing',
  'merging',
  'resolving-conflicts',
  'cleaning-merge',
  'checking-dependencies',
  'checking-tests',
  'checking-types',
  'packaging',
  'publishing',
  'ready',
  'failed',
  'cancelled',
]);

export function parseCindyMakeBuildLogs(value: unknown): CindyMakeBuildLogEntry[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const logs = value
    .filter(
      (entry): entry is { step: unknown; at: unknown } => !!entry && typeof entry === 'object',
    )
    .filter(
      (entry): entry is CindyMakeBuildLogEntry =>
        typeof entry.step === 'string' &&
        CINDY_MAKE_BUILD_LOG_STEPS.has(entry.step as CindyMakeBuildLogStep) &&
        typeof entry.at === 'number' &&
        Number.isFinite(entry.at),
    )
    .map((entry) => ({ step: entry.step, at: entry.at }))
    .slice(-80);
  return logs.length ? logs : undefined;
}

export function appendCindyMakeBuildLog(
  previous: CindyMakePersonalBuildState | undefined,
  next: CindyMakePersonalBuildState,
  at = Date.now(),
): CindyMakePersonalBuildState {
  if (
    next.buildId &&
    next.buildId === previous?.buildId &&
    !next.mergeSessionId &&
    previous.mergeSessionId
  )
    next = { ...next, mergeSessionId: previous.mergeSessionId };
  if (
    next.buildId &&
    next.buildId === previous?.buildId &&
    next.syncLatestSource === undefined &&
    previous.syncLatestSource !== undefined
  )
    next = { ...next, syncLatestSource: previous.syncLatestSource };
  const step: CindyMakeBuildLogStep | undefined =
    next.status === 'waiting'
      ? next.preparationStep
      : next.status === 'merging' && next.mergeStep
        ? next.mergeStep === 'conflicts'
          ? 'resolving-conflicts'
          : 'cleaning-merge'
        : next.status === 'checking'
          ? next.checkStep
            ? (('checking-' + next.checkStep) as CindyMakeBuildLogStep)
            : 'checking-dependencies'
          : next.status === 'failed'
            ? next.error === 'cancelled'
              ? 'cancelled'
              : 'failed'
            : next.status;
  if (!step) return next;
  const logs = previous?.logs ?? next.logs ?? [];
  if (logs.at(-1)?.step === step) return { ...next, logs };
  return {
    ...next,
    logs: [...logs, { step, at }].slice(-80),
  };
}

export function parseCindyMakeBuildError(
  value: unknown,
): NonNullable<CindyMakePersonalBuildState['error']> {
  switch (value) {
    case 'unavailable':
    case 'changed':
    case 'environment':
    case 'missingShell':
    case 'sourceSyncFailed':
    case 'checksFailed':
    case 'conflict':
    case 'baselineChanged':
    case 'interrupted':
    case 'cancelled':
    case 'cleanupFailed':
      return value;
    default:
      return 'buildFailed';
  }
}

export type CindyMakeTestAction =
  'start' | 'continue' | 'status' | 'build' | 'open-build' | 'resume-start' | 'resume-build';
