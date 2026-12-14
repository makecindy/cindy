import { ColdPiRehydrationError, type ColdPiRehydrationFailureCategory } from './coldPiRehydrationFailure.js';

export interface ColdPiSessionRow {
  agentKind: string;
  remoteHostId: string | null;
  sdkSessionId: string | null;
  workingDir: string | null;
}

export type ColdPiResumableRow<Row extends ColdPiSessionRow> = Row & {
  sdkSessionId: string;
  workingDir: string;
};

export interface ColdPiRehydrationDeps<
  Row extends ColdPiSessionRow,
  Opts extends { workingDir?: string; agentKind: string; remoteHostId?: string | null },
> {
  hasLiveSession(sessionId: string): boolean;
  loadSessionRow(sessionId: string): Promise<Row | undefined>;
  buildCreateOpts(sessionId: string, row: ColdPiResumableRow<Row>): Opts;
  checkWorkDirExists(
    sessionId: string,
    workingDir: Opts['workingDir'],
    agentKind: Opts['agentKind'],
    remoteHostId: Opts['remoteHostId'],
  ): Promise<boolean>;
  prepareCreateOpts(sessionId: string, createOpts: Opts): Promise<void>;
  bootstrapSession(createOpts: Opts): Promise<unknown>;
}

export function classifyColdPiRehydrationOutcome(input: {
  rehydrationFailed: boolean;
  liveAfterBootstrap: boolean;
}): 'verified' | 'degraded' | 'fail-closed' {
  if (input.liveAfterBootstrap) return 'verified';
  return input.rehydrationFailed ? 'degraded' : 'fail-closed';
}

async function stage<T>(
  category: ColdPiRehydrationFailureCategory,
  describe: string,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ColdPiRehydrationError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new ColdPiRehydrationError(category, `${describe}: ${message}`, { cause: error });
  }
}

export function createColdPiRehydrationForWindowVerification<
  Row extends ColdPiSessionRow,
  Opts extends { workingDir?: string; agentKind: string; remoteHostId?: string | null },
>(deps: ColdPiRehydrationDeps<Row, Opts>) {
  return async function rehydrateColdPiRuntimeForWindowVerification(sessionId: string): Promise<void> {
    if (deps.hasLiveSession(sessionId)) return;
    const row = await stage('session-lookup-failed', `session ${sessionId} row lookup failed`, () =>
      deps.loadSessionRow(sessionId),
    );
    if (!row) {
      throw new ColdPiRehydrationError('session-row-missing', `session ${sessionId} has no database row`);
    }
    if (row.agentKind !== 'pi' || row.remoteHostId) {
      throw new ColdPiRehydrationError(
        'not-local-pi',
        `session ${sessionId} is not a local Pi runtime (agentKind=${row.agentKind}${row.remoteHostId ? ', remote' : ''})`,
      );
    }
    if (!row.sdkSessionId) {
      throw new ColdPiRehydrationError('native-session-missing', `session ${sessionId} has no native Pi session to resume`);
    }
    if (!row.workingDir) {
      throw new ColdPiRehydrationError('working-dir-missing', `session ${sessionId} has no working directory`);
    }
    const createOpts = deps.buildCreateOpts(sessionId, row as ColdPiResumableRow<Row>);
    const workDirExists = await stage(
      'working-dir-probe-failed',
      `working directory probe failed for session ${sessionId}`,
      () => deps.checkWorkDirExists(sessionId, createOpts.workingDir, createOpts.agentKind, createOpts.remoteHostId),
    );
    if (!workDirExists) {
      throw new ColdPiRehydrationError('working-dir-missing', `working directory is missing for session ${sessionId}`);
    }
    await stage('session-options-failed', `session ${sessionId} create options could not be prepared`, () =>
      deps.prepareCreateOpts(sessionId, createOpts),
    );
    await stage('bootstrap-failed', `session ${sessionId} bootstrap failed`, () => deps.bootstrapSession(createOpts));
  };
}
