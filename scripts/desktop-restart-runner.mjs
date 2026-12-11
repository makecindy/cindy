#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveDesktopDevStartupConfig } from './shared/desktop-dev-region.mjs';

import { assertSharedDevMigrationPolicy } from './dev-migration-policy.mjs';
import {
  buildDesktopDevVerdictFromFailure,
  desktopRestartArgvConflictMessage,
  normalizeDesktopRestartArgv,
  printDesktopDevVerdict,
  restartContextFromArgv,
} from './desktop-dev-verdict.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function buildDesktopRestartSteps(argv, root = rootDir) {
  if (argv.includes('--kill-only')) {
    throw new Error('--kill-only is internal to the desktop restart pipeline');
  }

  const local = argv.includes('--local');
  const preserveRunning = argv.includes('--preserve-running');
  const forwarded = argv.filter(
    (arg) => arg !== '--' && arg !== '--local' && arg !== '--wait-ready',
  );
  const restartScript = path.join(root, 'scripts', 'restart-desktop-remote.mjs');
  const modeArgs = local ? ['--local'] : [];

  return [
    ...(preserveRunning ? [] : [{
      label: 'stop existing desktop dev processes',
      progress: 'stopping',
      command: process.execPath,
      args: [restartScript, ...modeArgs, ...forwarded, '--kill-only'],
    }]),
    {
      label: 'verify desktop dependencies',
      progress: 'dependencies',
      command: process.execPath,
      args: [path.join(root, 'scripts', 'ensure-deps.mjs')],
    },
    {
      label: 'verify desktop runtime assets',
      progress: 'assets',
      command: process.execPath,
      args: [path.join(root, 'scripts', 'ensure-dev-runtime-assets.mjs')],
    },
    {
      label: 'start desktop and wait for readiness',
      progress: 'launching',
      command: process.execPath,
      args: [restartScript, ...modeArgs, ...forwarded, '--wait-ready'],
    },
  ];
}

export class DesktopRestartStepError extends Error {
  constructor(message, { alreadyHasVerdict = false, exitCode = 1 } = {}) {
    super(message);
    this.name = 'DesktopRestartStepError';
    this.alreadyHasVerdict = alreadyHasVerdict;
    this.exitCode = exitCode;
  }
}

export function assertDesktopRestartStepSucceeded(step, result) {
  if (result?.error) throw result.error;
  if (result?.signal) {
    throw new DesktopRestartStepError(`${step.label} terminated by ${result.signal}`);
  }
  if ((result?.status ?? 0) !== 0) {
    throw new DesktopRestartStepError(
      `${step.label} failed with exit ${result.status ?? 1}`,
      {
        alreadyHasVerdict: Array.isArray(step.args)
          && (step.args.includes('--wait-ready') || step.args.includes('--kill-only')),
        exitCode: result.status ?? 1,
      },
    );
  }
}

function runStep(step) {
  const result = spawnSync(step.command, step.args, {
    cwd: rootDir,
    env: process.env,
    stdio: 'inherit',
  });
  assertDesktopRestartStepSucceeded(step, result);
}

export function runDesktopRestart(
  argv,
  root = rootDir,
  stepRunner = runStep,
  reportStep = (step) => process.stdout.write('DESKTOP_DEV_STEP=' + step + '\n'),
) {
  const normalizedArgv = normalizeDesktopRestartArgv(argv);
  const conflict = desktopRestartArgvConflictMessage(normalizedArgv);
  if (conflict) throw new Error(conflict);
  resolveDesktopDevStartupConfig({
    argv: normalizedArgv,
    mode: normalizedArgv.includes('--local') ? 'local' : 'remote',
  });
  assertSharedDevMigrationPolicy(root, normalizedArgv);
  for (const step of buildDesktopRestartSteps(normalizedArgv, root)) {
    reportStep(step.progress);
    stepRunner(step);
  }
}

function main() {
  const argv = normalizeDesktopRestartArgv(process.argv.slice(2));
  try {
    runDesktopRestart(argv);
  } catch (error) {
    if (!error?.alreadyHasVerdict) {
      printDesktopDevVerdict(buildDesktopDevVerdictFromFailure(error, {
        rootDir,
        ...restartContextFromArgv(argv),
      }));
    }
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(error?.exitCode ?? 1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
