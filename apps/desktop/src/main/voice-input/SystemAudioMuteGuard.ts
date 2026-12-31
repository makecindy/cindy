import { execFile, spawn } from 'node:child_process';

import {
  hasWindowsMuteDiagnostic,
  markWindowsFallbackFailure,
  WindowsHostMute,
  WindowsMuteError,
  throttleWindowsMuteFailures,
  WindowsMuteHelperMissing,
} from '../../../../remote-daemon/src/platform/windowsMute.js';
import { createLogger } from '../logger.js';
import {
  muteSystemOutputAndReadPrevious,
  setSystemOutputMuted,
} from '../windowsTaskbarNative.js';

const log = createLogger('voice-input:system-audio');

const reportWindowsMuteFailure = throttleWindowsMuteFailures((stage, code) => {
  log.warn('Windows host mute failed', { operation: 'hostMute', stage, code });
});

function fallbackLoadCode(cause: unknown) {
  const code = cause && typeof cause === 'object'
    ? Object.getOwnPropertyDescriptor(cause, 'code')?.value
    : undefined;
  switch (code) {
    case 'MODULE_NOT_FOUND':
    case 'ENOENT':
      return 'NOT_FOUND';
    case 'ERR_DLOPEN_FAILED':
      return 'DLOPEN_FAILED';
    case 'EACCES':
    case 'EPERM':
      return 'ACCESS_DENIED';
    default:
      return 'LOAD_FAILED';
  }
}

async function runWindowsFallback<T>(
  stage: 'fallback_apply' | 'fallback_restore',
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (failure) {
    const error = failure instanceof Error ? failure : new Error('SYSTEM_AUDIO_UNAVAILABLE');
    if (error.message === 'SYSTEM_AUDIO_UNAVAILABLE' && 'cause' in error) {
      reportWindowsMuteFailure('fallback_load', fallbackLoadCode(error.cause));
    } else {
      const unavailable = error.message === 'SYSTEM_AUDIO_UNAVAILABLE' ||
        error.message.startsWith('SYSTEM_AUDIO_UNAVAILABLE:');
      reportWindowsMuteFailure(stage, unavailable ? 'AUDIO_UNAVAILABLE' : 'NATIVE_FAILURE');
    }
    markWindowsFallbackFailure(error);
    throw error;
  }
}

type SharedMute = Pick<WindowsHostMute, 'set'> & Partial<Pick<WindowsHostMute, 'muteState'>>;

type AudioMuteOwner = number | 'remote-desktop' | symbol;

type LinuxSink = { tool: 'wpctl'; id: string; name: string } | { tool: 'pactl'; name: string };

type AudioSnapshot = {
  outputMuted: boolean;
  linuxSink?: LinuxSink;
};

const SUPPORTS_MUTE =
  process.platform === 'darwin' || process.platform === 'win32' || process.platform === 'linux';

export class SystemAudioMuteGuard {
  private shared?: SharedMute;
  private readonly owners = new Set<AudioMuteOwner>();
  private snapshot: AudioSnapshot | null = null;
  private pendingMutes = 0;
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly windowsMute?: () => Promise<SharedMute>) {}

  get hasPendingOrActiveMute(): boolean {
    return !!this.shared || this.pendingMutes > 0 || this.owners.size > 0 || this.snapshot !== null;
  }

  async mute(ownerId: AudioMuteOwner): Promise<void> {
    if (!SUPPORTS_MUTE) return;
    this.pendingMutes++;
    try {
      await this.enqueue(async () => {
        if (this.shared && this.owners.size === 0) await this.releaseOutput();
        if (this.shared?.muteState === 'unconfirmed') throw new WindowsMuteError();
        const reacquire = this.shared?.muteState === 'idle';
        if (this.owners.has(ownerId) && !reacquire) return;
        if (process.platform === 'win32' && this.windowsMute && !this.snapshot) {
          try {
            if (!this.shared || reacquire) {
              const shared = this.shared ?? await this.windowsMute();
              try {
                await shared.set(true);
                if (shared.muteState && shared.muteState !== 'requested') throw new WindowsMuteError();
              } catch (error) {
                if (shared.muteState && shared.muteState !== 'idle') this.shared = shared;
                throw error;
              }
              this.shared = shared;
            }
            this.owners.add(ownerId);
            return;
          } catch (error) {
            if (error instanceof WindowsMuteError) throw error;
            if (reacquire && error instanceof WindowsMuteHelperMissing) throw new WindowsMuteError();
            if (!(error instanceof WindowsMuteHelperMissing)) throw new Error('DESKTOP_HOST_MUTE_UNAVAILABLE');
          }
        }
        if (this.snapshot !== null && this.owners.size === 0) await this.dropRemovedOutput();
        if (this.snapshot === null) {
          let recorded: AudioSnapshot | null = null;
          await muteOutputAndReadSnapshot((snapshot) => {
            recorded = snapshot;
            this.snapshot = snapshot;
          });
          log.info('muted for voice input', {
            wasMuted: (recorded as AudioSnapshot | null)?.outputMuted,
          });
        } else if (this.owners.size === 0) {
          await setOutputMuted(true, this.snapshot.linuxSink, 'fallback_apply');
        }
        this.owners.add(ownerId);
      });
    } finally {
      this.pendingMutes--;
    }
  }

  async restore(ownerId: AudioMuteOwner): Promise<void> {
    if (!SUPPORTS_MUTE) return;
    await this.enqueue(async () => {
      this.owners.delete(ownerId);
      if (this.owners.size > 0) return;

      await this.releaseOutput();
    });
  }

  async restoreAll(): Promise<void> {
    if (!SUPPORTS_MUTE) return;
    await this.enqueue(async () => {
      this.owners.clear();
      await this.releaseOutput();
    });
  }

  private async releaseOutput(): Promise<void> {
    if (this.shared) {
      const shared = this.shared;
      try {
        await shared.set(false);
      } catch (error) {
        if (error instanceof WindowsMuteError) throw error;
        throw new Error('DESKTOP_HOST_MUTE_UNAVAILABLE');
      }
      this.shared = undefined;
      return;
    }
    const snapshot = this.snapshot;
    if (!snapshot || (await this.dropRemovedOutput())) return;
    await setOutputMuted(snapshot.outputMuted, snapshot.linuxSink);
    this.snapshot = null;
    log.info('restored after voice input', { muted: snapshot.outputMuted });
  }

  private async dropRemovedOutput(): Promise<boolean> {
    const sink = this.snapshot?.linuxSink;
    if (!sink || (await linuxSinkPresence(sink)) !== 'gone') return false;
    this.snapshot = null;
    log.info('muted output was removed; nothing to restore', { tool: sink.tool });
    return true;
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    const next = this.tail.then(job, job);
    this.tail = next.catch((error) => {
      if (hasWindowsMuteDiagnostic(error)) return;
      const code = error instanceof Error && error.message === 'DESKTOP_HOST_MUTE_UNAVAILABLE'
        ? 'DESKTOP_HOST_MUTE_UNAVAILABLE'
        : 'SYSTEM_AUDIO_UNAVAILABLE';
      log.warn('system audio mute job failed', { error: code });
    });
    return next;
  }
}

let resolveWindowsInput: (() => Promise<string>) | undefined;

export function bindWindowsMuteHelper(resolveBinary: () => Promise<string>): void {
  resolveWindowsInput ??= resolveBinary;
}

export const systemAudioMuteGuard = new SystemAudioMuteGuard(async () => {
  if (!resolveWindowsInput) throw new WindowsMuteHelperMissing();
  let binary: string;
  try {
    binary = await resolveWindowsInput();
  } catch {
    reportWindowsMuteFailure('launch', 'START_FAILED');
    throw new WindowsMuteHelperMissing();
  }
  return new WindowsHostMute(() => binary, undefined, reportWindowsMuteFailure);
});

async function muteOutputAndReadSnapshot(record: (snapshot: AudioSnapshot) => void): Promise<void> {
  if (process.platform === 'darwin') {
    const out = await runOsascript([
      'set wasMuted to output muted of (get volume settings)',
      'if wasMuted is false then set volume with output muted',
      'return wasMuted',
    ]);
    record({ outputMuted: out.trim() === 'true' });
    return;
  }
  if (process.platform === 'linux') {
    const linuxSink = await readLinuxDefaultSink();
    const outputMuted = await readLinuxSinkMuted(linuxSink);
    record({ outputMuted, linuxSink });
    if (!outputMuted) await setLinuxSinkMuted(linuxSink, true);
    return;
  }
  if (process.platform === 'win32') {
    const outputMuted = await runWindowsFallback('fallback_apply', muteSystemOutputAndReadPrevious);
    record({ outputMuted });
    return;
  }
  record({ outputMuted: false });
}

async function setOutputMuted(
  muted: boolean,
  linuxSink?: LinuxSink,
  stage: 'fallback_apply' | 'fallback_restore' = 'fallback_restore',
): Promise<void> {
  if (process.platform === 'linux') {
    if (!linuxSink) throw new Error('SYSTEM_AUDIO_UNAVAILABLE');
    await setLinuxSinkMuted(linuxSink, muted);
    return;
  }
  if (process.platform === 'darwin') {
    await runOsascript([
      muted ? 'set volume with output muted' : 'set volume without output muted',
    ]);
    return;
  }
  if (process.platform === 'win32') {
    await runWindowsFallback(stage, () => setSystemOutputMuted(muted));
    return;
  }
}

type RunTool = (tool: 'wpctl' | 'pactl', args: string[]) => Promise<string>;

const LINUX_AUDIO_TOOL_PATHS: Readonly<Record<'wpctl' | 'pactl', string>> = {
  wpctl: '/usr/bin/wpctl',
  pactl: '/usr/bin/pactl',
};

const defaultRunLinuxTool: RunTool = (tool, args) =>
  new Promise((resolve, reject) => {
    execFile(
      LINUX_AUDIO_TOOL_PATHS[tool],
      args,
      { timeout: 2000, maxBuffer: 64 * 1024, env: { ...process.env, LC_ALL: 'C' } },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
let runLinuxTool: RunTool = defaultRunLinuxTool;

export function setLinuxAudioToolRunnerForTesting(runner: RunTool | null): void {
  runLinuxTool = runner ?? defaultRunLinuxTool;
}

const WPCTL_DEFAULT_SINK = '@DEFAULT_AUDIO_SINK@';

function parseWpctlInspect(output: string): { id: string; name: string } | null {
  const id = /^id (\d+),/.exec(output.trim())?.[1];
  const name = /^\s*\*?\s*node\.name = "([^"]+)"\s*$/m.exec(output)?.[1];
  return id && name ? { id, name } : null;
}

export async function linuxSinkPresence(sink: LinuxSink): Promise<'present' | 'gone' | 'unknown'> {
  if (sink.tool === 'wpctl') {
    try {
      const node = parseWpctlInspect(await runLinuxTool('wpctl', ['inspect', sink.id]));
      return node?.id === sink.id && node.name === sink.name ? 'present' : 'gone';
    } catch {
      try {
        await runLinuxTool('wpctl', ['inspect', WPCTL_DEFAULT_SINK]);
        return 'gone';
      } catch {
        return 'unknown';
      }
    }
  }
  try {
    const names = (await runLinuxTool('pactl', ['list', 'short', 'sinks']))
      .split(/\r?\n/)
      .map((line) => line.split('\t')[1]);
    return names.includes(sink.name) ? 'present' : 'gone';
  } catch {
    return 'unknown';
  }
}

export async function readLinuxDefaultSink(): Promise<LinuxSink> {
  try {
    const node = parseWpctlInspect(await runLinuxTool('wpctl', ['inspect', WPCTL_DEFAULT_SINK]));
    if (node) return { tool: 'wpctl', ...node };
  } catch {
  }
  try {
    const name = (await runLinuxTool('pactl', ['get-default-sink'])).trim();
    if (/^[^\s@]+$/.test(name)) return { tool: 'pactl', name };
  } catch {
  }
  throw new Error('SYSTEM_AUDIO_UNAVAILABLE');
}

export async function readLinuxSinkMuted(sink: LinuxSink): Promise<boolean> {
  if (sink.tool === 'wpctl') {
    const out = (await runLinuxTool('wpctl', ['get-volume', sink.id])).trim();
    if (!out.startsWith('Volume:')) throw new Error('SYSTEM_AUDIO_UNAVAILABLE');
    return out.includes('[MUTED]');
  }
  const match = /^Mute:\s*(yes|no)$/m.exec(await runLinuxTool('pactl', ['get-sink-mute', sink.name]));
  if (!match) throw new Error('SYSTEM_AUDIO_UNAVAILABLE');
  return match[1] === 'yes';
}

export async function setLinuxSinkMuted(sink: LinuxSink, muted: boolean): Promise<void> {
  if (sink.tool === 'wpctl') await runLinuxTool('wpctl', ['set-mute', sink.id, muted ? '1' : '0']);
  else await runLinuxTool('pactl', ['set-sink-mute', sink.name, muted ? '1' : '0']);
}

function runOsascript(commands: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = commands.flatMap((command) => ['-e', command]);
    const proc = spawn('osascript', args);
    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (data) => {
      stdout += data.toString();
    });
    proc.stderr.on('data', (data) => {
      stderr += data.toString();
    });
    proc.on('error', reject);
    proc.on('exit', (code) => {
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new Error(stderr.trim() || `osascript exited ${code}`));
      }
    });
  });
}
