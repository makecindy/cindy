import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import type { PiSubagentRunnerLaunchRequest } from '@cindy/maker-core';

function resolveLaunchPath(file: string): string {
  const resolved = path.resolve(file);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isContainedRunnerLayout(
  runId: string,
  runDir: string,
  runnerFile: string,
  configFile: string,
): boolean {
  return path.basename(runnerFile) === 'runner.cjs'
    && path.basename(configFile) === 'config.json'
    && path.dirname(runnerFile) === runDir
    && path.dirname(configFile) === runDir
    && path.basename(runDir) === runId;
}

export function resolvePiSubagentRunnerLaunchPaths(
  request: PiSubagentRunnerLaunchRequest,
): { requestedRunnerFile: string; requestedConfigFile: string } {
  const requestedRunDir = path.resolve(request.runDir);
  const requestedRunnerFile = path.resolve(request.runnerFile);
  const requestedConfigFile = path.resolve(request.configFile);
  const runDir = resolveLaunchPath(request.runDir);
  const runnerFile = resolveLaunchPath(request.runnerFile);
  const configFile = resolveLaunchPath(request.configFile);
  if (
    !isContainedRunnerLayout(request.runId, requestedRunDir, requestedRunnerFile, requestedConfigFile)
    || !isContainedRunnerLayout(request.runId, runDir, runnerFile, configFile)
  ) {
    throw new Error('PI Subagent runner paths are invalid');
  }
  return { requestedRunnerFile, requestedConfigFile };
}

export function killPiSubagentRunnerPid(pid: number | undefined, signal?: NodeJS.Signals): boolean {
  if (pid !== undefined && process.platform === 'win32') {
    const args = ['/PID', String(pid), '/T'];
    if (signal === 'SIGKILL') args.push('/F');
    try {
      const child = execFile('taskkill', args, {
        windowsHide: true,
        timeout: 5_000,
      }, (error: Error | null) => {
        if (!error) return;
        try {
          process.kill(pid, signal ?? 'SIGTERM');
        } catch {
        }
      });
      child.unref?.();
      return true;
    } catch {
    }
  }
  if (pid !== undefined) {
    try {
      process.kill(pid, signal ?? 'SIGTERM');
      return true;
    } catch {
    }
  }
  return false;
}
