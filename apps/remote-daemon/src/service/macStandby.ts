import type { ServiceCommandRunner } from './serviceManager.js';
import { MAC_RESTART_INTERVAL_SECONDS, type PlatformServiceSpec } from './platformService.js';

const LAUNCHCTL_SERVICE_NOT_FOUND = 113;

interface MacJob {
  domain: string;
  spec: PlatformServiceSpec;
  nodeExecutable: string;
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
  if (fields.get('path') !== job.spec.unitPath || fields.get('program') !== job.nodeExecutable) {
    return { state: 'unknown' } as const;
  }
  if (fields.get('state') !== 'spawn scheduled' || fields.has('pid') || !failed ||
      !Number.isSafeInteger(runs) || runs < 1) return { state: 'loaded' } as const;
  return { state: 'failed', runs, legacy: fields.get('minimum runtime') === '2' } as const;
}

export class MacStandbyRecovery {
  private failure?: { version: string; runs: number };
  private nextInstall?: { version: string | null; at: number };
  private nextFileCheck?: { version: string; at: number };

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
    if (status.state === 'unknown') return 'observe';
    if (status.state === 'loaded') return 'wait';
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
