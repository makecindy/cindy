import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { once } from 'node:events';
import { open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { releaseLauncher, verifyPackagedHost } from '../../apps/host/scripts/host-package-launch.ts';
import { readHostEndpoint, readHostProcessStatus, requestHostStop } from '../../apps/host/src/control.mjs';
import { fail, until } from './run-dir.mts';

export type HostRun = { child: ChildProcess; pid: number; instanceId: string; baseUrl: string; token: string; started: string; exit: Promise<number | null> };
type Endpoint = { pid: number; instanceId: string; baseUrl: string };
type Status = { running: boolean; pid?: number; instanceId?: string; runtime?: { state?: string; owner?: string; detail?: string } };

export const readStatus = (profile: string) => readHostProcessStatus(profile) as Promise<Status>;
export const readEndpoint = (profile: string) => readHostEndpoint(profile) as Endpoint | null;

export async function spawnWithHostLog(command: string, args: string[], options: SpawnOptions, log: string) {
  const output = await open(log, 'a');
  try {
    const child = spawn(command, args, { ...options, stdio: ['ignore', output.fd, output.fd] });
    const exit = new Promise<number | null>(resolve => child.once('close', code => resolve(code)));
    await once(child, 'spawn');
    return { child, exit };
  } finally {
    await output.close();
  }
}

export async function startHost(root: string, profile: string, env: NodeJS.ProcessEnv, log: string, deadline: number, signedOut = false): Promise<HostRun> {
  const entry = releaseLauncher(root, ['serve']);
  const { child, exit } = await spawnWithHostLog(entry.command, entry.args, { cwd: profile, env,
    windowsVerbatimArguments: entry.windowsVerbatimArguments, windowsHide: true }, log);
  try {
    const endpoint = await until('the Host endpoint', deadline, () => {
      if (child.exitCode !== null) fail('assertion', `A1 Host exited with ${child.exitCode} before listening; see host.log`);
      const current = readEndpoint(profile);
      return current && current.pid ? current : undefined;
    });
    await until('the Host runtime', deadline, async () => {
      const status = await readStatus(profile);
      const state = status.runtime?.state;
      if (state === 'error' || state === 'blocked') fail('assertion', `A1 Host runtime is ${state}: ${status.runtime?.detail ?? ''}`);
      return signedOut ? (state === 'uninitialized' && status.runtime?.detail === 'no signed-in session' ? status : undefined)
        : state === 'ready' ? status : undefined;
    });
    const identity = verifyPackagedHost(root, endpoint.pid, child.pid!);
    const token = (await readFile(path.join(profile, 'host-api-token'), 'utf8')).trim();
    return { child, pid: endpoint.pid, instanceId: endpoint.instanceId, baseUrl: endpoint.baseUrl, token, started: identity.started, exit };
  } catch (error) {
    if (child.exitCode === null) child.kill('SIGTERM');
    throw error;
  }
}

export async function stopHost(profile: string, host: HostRun, deadline: number) {
  if (host.child.exitCode === null) {
    const reply = await requestHostStop(profile).catch(() => null);
    if (!reply?.stopping) fail('cleanup', 'Host refused the managed stop');
  }
  const code = await Promise.race([host.exit, until('the Host to exit', deadline, () => (host.child.exitCode === null ? undefined : host.child.exitCode))]);
  if (code !== 0) fail('cleanup', `Host exited with ${code}`);
  await until('the Host endpoint to be released', deadline, () => (readEndpoint(profile) ? undefined : true));
}

export type Reply = { status: number; body: any };

export async function hostApi(host: Pick<HostRun, 'baseUrl' | 'token'>, pathname: string, body: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const response = await fetch(`${host.baseUrl}${pathname}`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: { authorization: `Bearer ${host.token}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body ?? null) });
  const text = await response.text();
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: response.status, body: parsed };
}

export async function hostCall(host: Pick<HostRun, 'baseUrl' | 'token'>, pathname: string, body: unknown, label: string) {
  const reply = await hostApi(host, pathname, body);
  if (reply.status < 200 || reply.status > 299) fail('assertion', `${label}: ${pathname} returned ${reply.status} ${JSON.stringify(reply.body).slice(0, 300)}`);
  return reply.body;
}

export function readEventFrames(text: string) {
  const frames: { id?: number; type?: string; sessionId?: string }[] = [];
  for (const block of text.split('\n\n')) {
    const id = /^id: (\d+)$/m.exec(block)?.[1];
    const data = /^data: (.+)$/m.exec(block)?.[1];
    if (!data) continue;
    try { frames.push({ ...JSON.parse(data), ...(id ? { id: Number(id) } : {}) }); } catch { frames.push({ type: 'unparsed' }); }
  }
  return frames;
}
