import { EventEmitter } from 'node:events';
import path from 'node:path';
import { utilityProcess } from 'electron';
import { adaptPluginNodeProcess, mergeMissingEnv } from '../cindy-brain/nodeRuntimeProcessAdapter.js';
import { GHOST_NODE_CHILD_MODE_FLAG } from '../../shared/ghost.js';
import type { FeishuLocalNodeLauncher } from '@cindy/mcps/feishu-local';

const SERVICE_NAME = 'cindy-feishu-local-cli';

/**
 * Desktop launches a resolved npm .cmd JS entrypoint through Electron's
 * utilityProcess. process.execPath is Cindy/Electron in packaged builds and
 * cannot run Node scripts with RunAsNode disabled.
 */
export const launchFeishuLocalNodeWithUtilityProcess: FeishuLocalNodeLauncher = (
  entrypoint,
  argv,
  env,
  cwd,
) => {
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') childEnv[key] = value;
  }
  // The shared port has already stripped account-scoped `LARKSUITE_CLI_*`
  // overrides. Inheriting `process.env` here would restore them; only add the
  // launcher-owned service identity to the caller's filtered environment.
  mergeMissingEnv(childEnv, { CINDY_GHOST_ID: SERVICE_NAME });
  const child = utilityProcess.fork(
    path.join(__dirname, 'nodeRuntimeWorkerProcess.desktop.js'),
    [entrypoint, GHOST_NODE_CHILD_MODE_FLAG, ...argv],
    {
      cwd,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      serviceName: SERVICE_NAME,
    },
  );
  const worker = adaptPluginNodeProcess(child, true);
  const events = new EventEmitter();
  let exitCode: number | null = null;
  let exited = false;
  let streams = 2;
  let closed = false;
  let drainTimer: NodeJS.Timeout | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(drainTimer);
    events.emit('close', exitCode, null);
  };
  for (const stream of [worker.stdout, worker.stderr]) {
    (stream as NodeJS.ReadableStream).once('end', () => {
      streams -= 1;
      if (exited && streams === 0) close();
    });
  }
  worker.on('error', error => events.emit('error', error));
  worker.on('exit', code => {
    exitCode = code;
    exited = true;
    if (streams === 0) close();
    else drainTimer = setTimeout(close, 100);
  });
  return Object.assign(events, {
    stdout: worker.stdout,
    stderr: worker.stderr,
    kill: (signal?: NodeJS.Signals) => worker.kill(signal),
  }) as unknown as ReturnType<FeishuLocalNodeLauncher>;
};
