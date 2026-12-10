import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { readHostEndpoint, readHostProcessStatus } from './control.mjs';

function processExists(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

export async function existingHost(profile, deps = {}) {
  const endpoint = (deps.readEndpoint ?? readHostEndpoint)(profile);
  if (!endpoint) return null;
  if (!(deps.processExists ?? processExists)(endpoint.pid)) return null;
  if (!endpoint.instanceId) throw new Error('Host has no instance identity; update it while tasks are idle');
  const status = await (deps.status ?? readHostProcessStatus)(profile);
  if (status.running !== true || status.instanceId !== endpoint.instanceId || status.pid !== endpoint.pid
    || status.baseUrl !== endpoint.baseUrl) {
    throw new Error('Existing Host could not be verified; no process was stopped or replaced');
  }
  if (status.clientProtocol !== 1) throw new Error('Host does not support pinned client attachment; update it while tasks are idle');
  return status;
}

export async function ensureBackgroundHost({ profile, command, args, cwd, env = process.env,
  timeoutMs = 60_000 }, deps = {}) {
  const inspect = deps.existingHost ?? existingHost;
  const current = deps.maintenanceSpawn ? null : await inspect(profile);
  if (current) return { ...current, started: false };
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  const log = path.join(profile, 'host-background.log');
  const output = fs.openSync(log, 'a', 0o600);
  const childEnv = { ...env, CINDY_HOST_DATA_DIR: profile };
  for (const key of ['CINDY_PERSONAL_MONITOR_DIR', 'CINDY_PERSONAL_GENERATION', 'CINDY_HOST_API',
    'CINDY_HOST_INSTANCE', 'ELECTRON_RUN_AS_NODE', 'NODE_CHANNEL_FD', 'NODE_CHANNEL_SERIALIZATION_MODE']) delete childEnv[key];
  let child, launchError, expected;
  try {
    fs.fchmodSync(output, 0o600);
    const options = {
      cwd, env: childEnv, detached: true, windowsHide: true, stdio: ['ignore', output, output],
    };
    if (deps.maintenanceSpawn) {
      const claim = await deps.maintenanceSpawn(command, args, options, { profile, inspect: () => inspect(profile), timeoutMs });
      if (claim.ready) return { ...claim.ready, started: false };
      child = claim.child;
      expected = claim.expected;
    } else child = (deps.spawn ?? spawn)(command, args, options);
    child?.once('error', error => { launchError = error; });
    child?.unref();
  } finally { fs.closeSync(output); }
  const now = deps.now ?? Date.now;
  const wait = deps.wait ?? delay;
  const deadline = now() + timeoutMs;
  do {
    const ready = await inspect(profile);
    if (ready) {
      if (expected && (ready.pid !== expected.pid || ready.instanceId !== expected.instanceId))
        throw new Error('Ready Host differs from claimed instance');
      return { ...ready, started: ready.pid === child?.pid, log };
    }
    if (launchError) throw new Error(`Cannot start Host; inspect ${log}`, { cause: launchError });
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      throw new Error(`Host exited before readiness; inspect ${log}`);
    }
    await wait(100);
  } while (now() < deadline);
  throw new Error(`Host readiness timed out; process was not stopped. Inspect ${log}`);
}
