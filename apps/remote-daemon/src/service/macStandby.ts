import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildRemoteDaemonPaths, type RemoteDaemonPaths } from '../paths.js';
import { computeDirectorySha256 } from '../upgrade/versionedStore.js';
import type { ServiceCommandRunner } from './serviceManager.js';
import { buildPlatformServiceSpec, MAC_RESTART_INTERVAL_SECONDS, type PlatformServiceSpec } from './platformService.js';

const LAUNCHCTL_SERVICE_NOT_FOUND = 113;
const BUNDLE = 'CindyRemoteDaemon.app';
const ENTRY = 'Contents/MacOS/CindyRemoteDaemon';

export function macSupervisorExecutable(paths: RemoteDaemonPaths) {
  return path.join(paths.stateDir, BUNDLE, ENTRY);
}

export async function installMacSupervisor(paths: RemoteDaemonPaths, authorized: () => boolean, run: ServiceCommandRunner) {
  if (!authorized()) return;
  const current = await fs.realpath(paths.currentLink);
  if (path.dirname(current) !== await fs.realpath(paths.versionsDir)) throw new Error('REMOTE_DAEMON_SUPERVISOR_INVALID');
  const source = path.join(current, BUNDLE);
  if (!(await fs.lstat(source)).isDirectory()) throw new Error('REMOTE_DAEMON_SUPERVISOR_INVALID');
  const verify = async (bundle: string) => {
    const { stdout } = await run('/usr/bin/codesign', ['-dr', '-', source]);
    const requirement = /^(?:# )?designated => (.+)$/m.exec(stdout)?.[1];
    if (!requirement) throw new Error('REMOTE_DAEMON_SUPERVISOR_IDENTITY_MISSING');
    await run('/usr/bin/codesign', ['--verify', '--strict', '-R', '=' + requirement, bundle]);
  };
  const app = path.join(paths.stateDir, BUNDLE);
  const installed = await fs.lstat(app).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (installed) {
    if (!installed.isDirectory()) throw new Error('REMOTE_DAEMON_SUPERVISOR_INVALID');
    await fs.access(macSupervisorExecutable(paths), constants.X_OK);
    await verify(app);
    return;
  }
  const staging = await fs.mkdtemp(path.join(paths.stateDir, '.supervisor-'));
  const copy = path.join(staging, BUNDLE);
  try {
    const expected = await computeDirectorySha256(source);
    await fs.cp(source, copy, { recursive: true, mode: constants.COPYFILE_FICLONE });
    await fs.access(path.join(copy, ENTRY), constants.X_OK);
    if (expected !== await computeDirectorySha256(copy)) throw new Error('REMOTE_DAEMON_SUPERVISOR_DIGEST_MISMATCH');
    await verify(copy);
    if (authorized()) await fs.rename(copy, app);
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

interface MacJob {
  domain: string;
  spec: PlatformServiceSpec;
  executable: string;
  legacyExecutable?: string;
  version: string | null;
  runCommand: ServiceCommandRunner;
}

async function inspectJob(job: MacJob) {
  let stdout: string;
  try {
    ({ stdout } = await job.runCommand('launchctl', ['print', `${job.domain}/${job.spec.serviceName}`]));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === LAUNCHCTL_SERVICE_NOT_FOUND) return { state: 'missing' } as const;
    throw new Error('REMOTE_DAEMON_JOB_QUERY_FAILED', { cause: error });
  }
  const fields = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    const match = /^\t([^\s=][^=]*?) = (.+)$/.exec(line);
    if (match) fields.set(match[1]!, match[2]!);
  }
  const runs = Number(fields.get('runs'));
  const failed = /^[1-9]\d*$/.test(fields.get('last exit code') ?? '') || fields.has('last terminating signal');
  if (fields.get('path') !== job.spec.unitPath || (fields.get('program') !== job.executable &&
      (!job.legacyExecutable || fields.get('program') !== job.legacyExecutable))) {
    return { state: 'unknown' } as const;
  }
  const nodeJob = fields.get('program') === job.legacyExecutable;
  const pid = Number(fields.get('pid'));
  if (fields.get('state') === 'running' && Number.isSafeInteger(pid) && pid > 1) {
    return { state: 'running', pid, nodeJob } as const;
  }
  if (fields.get('state') !== 'spawn scheduled' || fields.has('pid') || !failed ||
      !Number.isSafeInteger(runs) || runs < 1) return { state: 'loaded', nodeJob } as const;
  return { state: 'failed', nodeJob, runs, legacy: fields.get('minimum runtime') === '2' } as const;
}

export class MacStandbyRecovery {
  private nodeJob = false;
  private failure?: { version: string; runs: number };
  private nextInstall?: { version: string | null; at: number };
  private nextFileCheck?: { version: string; at: number };

  get needsNodeRuntime() {
    return this.nodeJob;
  }

  shouldCheckFiles(version: string) {
    const now = performance.now();
    if (this.nextFileCheck?.version === version && now < this.nextFileCheck.at) return false;
    this.nextFileCheck = { version, at: now + MAC_RESTART_INTERVAL_SECONDS * 1000 };
    return true;
  }

  async plan(job: MacJob) {
    const previous = this.failure;
    this.failure = undefined;
    const status = await inspectJob(job);
    this.nodeJob = status.nodeJob === true;
    if (status.state === 'unknown') return 'observe';
    if (status.state === 'loaded' || status.state === 'running') return 'wait';
    if (status.state === 'failed') {
      if (!status.legacy || !job.version) return 'scheduled';
      this.failure = { version: job.version, runs: status.runs };
      if (previous?.version !== job.version || previous.runs >= status.runs) return 'scheduled';
    }
    if (this.nextInstall?.version === job.version && performance.now() < this.nextInstall.at) {
      return status.state === 'missing' ? 'cooldown' : 'scheduled';
    }
    this.nextInstall = { version: job.version, at: performance.now() + MAC_RESTART_INTERVAL_SECONDS * 1000 };
    return status.state === 'missing' ? 'install' : 'migrate';
  }

  async stillFailing(job: MacJob) {
    const status = await inspectJob(job);
    return status.state === 'failed' && status.legacy && this.failure?.version === job.version &&
      status.runs === this.failure.runs;
  }
}

export async function migrateMacStandby(options: {
  daemonRoot: string;
  homeDir: string;
  brandSlug: string;
  uid: number;
  authorized: () => boolean;
  reserve: (pid: number) => Promise<boolean>;
  runCommand: ServiceCommandRunner;
}): Promise<'current' | 'retry' | 'restarted'> {
  const paths = buildRemoteDaemonPaths(options.daemonRoot, 'darwin');
  const program = macSupervisorExecutable(paths);
  const nodeExecutable = path.join(paths.stateDir, 'node');
  const config = {
    platform: 'darwin' as const, daemonRoot: paths.root, homeDir: options.homeDir, brandSlug: options.brandSlug,
    nodeExecutable, appBundleExecutable: path.join(paths.currentLink, BUNDLE, ENTRY),
  };
  const spec = buildPlatformServiceSpec({ ...config, macSupervisorExecutable: program });
  const { authorized, runCommand } = options;
  const domain = `gui/${options.uid}`;
  const job = { domain, runCommand, spec, executable: program, legacyExecutable: nodeExecutable, version: null };
  if (!authorized()) return 'retry';
  const status = await inspectJob(job);
  if (status.state !== 'running') return 'retry';
  if (!status.nodeJob) return 'current';
  const original = await fs.readFile(spec.unitPath, 'utf8');
  const legacyArgs = /<key>ProgramArguments<\/key>.*?<\/array>/s.exec(buildPlatformServiceSpec(config).content)?.[0];
  if (!legacyArgs || !original.includes(legacyArgs) || !authorized()) return 'retry';
  await installMacSupervisor(paths, authorized, runCommand);
  if (!authorized()) return 'retry';
  const write = async (contents: string, expected: string) => {
    const temp = spec.unitPath + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(temp, contents, { flag: 'wx', mode: 0o644 });
      if (await fs.readFile(spec.unitPath, 'utf8') !== expected || !authorized()) return false;
      await fs.rename(temp, spec.unitPath);
      return true;
    } finally {
      await fs.rm(temp, { force: true });
    }
  };
  const start = performance.now();
  if (!await options.reserve(status.pid) || !authorized()) return 'retry';
  const check = await inspectJob(job);
  if (check.state !== 'running' || !check.nodeJob || check.pid !== status.pid || !authorized()) return 'retry';
  if (!await write(spec.content, original)) return 'retry';
  const bootstrap = async () => {
    for (const backoff of [0, 100, 300, 600, 1000]) {
      if (backoff) await delay(backoff);
      if (!authorized()) return false;
      try {
        await runCommand('launchctl', ['bootstrap', domain, spec.unitPath]);
        return true;
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 5) || backoff === 1000) throw error;
      }
    }
    return false;
  };
  try {
    if (!authorized() || performance.now() - start > 5000) {
      if (authorized()) await write(original, spec.content);
      return 'retry';
    }
    await runCommand('launchctl', ['bootout', `${domain}/${spec.serviceName}`]);
    return await bootstrap() ? 'restarted' : 'retry';
  } catch (error) {
    if (authorized() && await write(original, spec.content) && authorized()) {
      await bootstrap().catch(() => {});
    }
    throw error;
  }
}
