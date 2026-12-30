import { createLogger } from '../logger';
import { gitExec, GitExecError, GIT_OUTPUT_INCOMPLETE, type GitExecOpts } from './gitExec';

const log = createLogger('gitExec');

export async function gitExecSettledWrite(args: readonly string[], cwd: string, opts?: GitExecOpts, run = gitExec): Promise<void> {
  try {
    await run(args, cwd, { ...opts, settleAfterExit: true });
  } catch (error) {
    if (!(error instanceof GitExecError) || error.exitCode !== 0 || error.cause?.code !== GIT_OUTPUT_INCOMPLETE) throw error;
    log.warn(error.message);
  }
}
