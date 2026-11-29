import { execFile, spawn } from 'node:child_process';

import { createLogger } from '../logger.js';

const log = createLogger('voice-input:system-audio');

// Legacy windows are numeric; each recording and the remote session have separate identities.
type AudioMuteOwner = number | 'remote-desktop' | symbol;

/** Linux restores the exact output it muted, even if the default changes meanwhile. */
type LinuxSink = { tool: 'wpctl'; id: string } | { tool: 'pactl'; name: string };

type AudioSnapshot = {
  outputMuted: boolean;
  linuxSink?: LinuxSink;
};

type LoudnessModule = {
  getMuted(): Promise<boolean>;
  setMuted(muted: boolean): Promise<void>;
};

// loudness 在 Windows 上通过包内自带的 adjust_get_current_system_volume_vista_plus.exe
// 调 Core Audio API 读/写系统输出 mute 状态。Mac 仍走原有的 osascript（无新依赖、
// 已验证稳定）。Linux 用 PipeWire 的 wpctl，没有时退回 PulseAudio 的 pactl。其他平台 no-op。
//
// 使用 lazy 动态 import 而非 top-level import 的原因:
//   - packaged Mac 版本里我们刻意不打包 loudness（见 forge.config.ts 的
//     bundleNativeDeps），top-level import 会在 Mac 启动时直接 ENOENT。
//   - dev 模式下根 node_modules 里有 loudness/execa，所以三平台都能 require 通；
//     但 Mac 上根本不会进 win32 分支，也就永远不会真的 load 它。
let loudnessCache: LoudnessModule | null | undefined;
async function loadLoudness(): Promise<LoudnessModule | null> {
  if (process.platform !== 'win32') return null;
  if (loudnessCache !== undefined) return loudnessCache;
  try {
    const mod = await import('loudness');
    loudnessCache =
      (mod as { default?: LoudnessModule }).default ?? (mod as unknown as LoudnessModule);
  } catch (err) {
    log.warn('failed to load loudness on Windows', {
      error: err instanceof Error ? err.message : String(err),
    });
    loudnessCache = null;
  }
  return loudnessCache;
}

const SUPPORTS_MUTE =
  process.platform === 'darwin' || process.platform === 'win32' || process.platform === 'linux';

/**
 * SystemAudioMuteGuard temporarily mutes system output while dictation is active.
 *
 * It preserves the user's prior muted state and uses owner ids so overlapping
 * voice-input sessions cannot restore audio until the last owner finishes.
 *
 * Platform support:
 *   - macOS:   `osascript` set/get volume (no extra deps).
 *   - Windows: `loudness` npm package (ships a tiny native helper exe).
 *   - Linux:   `wpctl` (PipeWire) or `pactl` (PulseAudio) on the default output.
 *   - other:   no-op (graceful degradation).
 */
export class SystemAudioMuteGuard {
  private readonly owners = new Set<AudioMuteOwner>();
  private snapshot: AudioSnapshot | null = null;
  private pendingMutes = 0;
  private tail: Promise<void> = Promise.resolve();

  /** Includes the async OS mutation so speaker playback cannot race a starting dictation. */
  get hasPendingOrActiveMute(): boolean {
    return this.pendingMutes > 0 || this.owners.size > 0 || this.snapshot !== null;
  }

  async mute(ownerId: AudioMuteOwner): Promise<void> {
    if (!SUPPORTS_MUTE) return;
    this.pendingMutes++;
    try {
      await this.enqueue(async () => {
        if (this.owners.has(ownerId)) return;
        if (this.snapshot === null) {
          this.snapshot = await muteOutputAndReadSnapshot();
          log.info('muted for voice input', { ownerId, wasMuted: this.snapshot.outputMuted });
        } else if (this.owners.size === 0) {
          // A rejected restore may still have reached the OS. Reassert mute for
          // the new owner without replacing the outstanding original snapshot.
          await setOutputMuted(true, this.snapshot.linuxSink);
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

      // A failed OS restore leaves the snapshot pending, even after its owner
      // has ended. A later restore or mute cycle must retain that original state.
      const snapshot = this.snapshot;
      if (!snapshot) return;
      await setOutputMuted(snapshot.outputMuted, snapshot.linuxSink);
      this.snapshot = null;
      log.info('restored after voice input', { ownerId, muted: snapshot.outputMuted });
    });
  }

  async restoreAll(): Promise<void> {
    if (!SUPPORTS_MUTE) return;
    await this.enqueue(async () => {
      this.owners.clear();
      const snapshot = this.snapshot;
      if (!snapshot) return;
      await setOutputMuted(snapshot.outputMuted, snapshot.linuxSink);
      this.snapshot = null;
      log.info('restored all voice input owners', { muted: snapshot.outputMuted });
    });
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    const next = this.tail.then(job, job);
    this.tail = next.catch((error) => {
      log.warn('system audio mute job failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return next;
  }
}

export const systemAudioMuteGuard = new SystemAudioMuteGuard();

async function muteOutputAndReadSnapshot(): Promise<AudioSnapshot> {
  if (process.platform === 'darwin') {
    const out = await runOsascript([
      'set wasMuted to output muted of (get volume settings)',
      'if wasMuted is false then set volume with output muted',
      'return wasMuted',
    ]);
    return { outputMuted: out.trim() === 'true' };
  }
  if (process.platform === 'linux') {
    const linuxSink = await readLinuxDefaultSink();
    const outputMuted = await readLinuxSinkMuted(linuxSink);
    if (!outputMuted) await setLinuxSinkMuted(linuxSink, true);
    return { outputMuted, linuxSink };
  }

  const outputMuted = await readOutputMuted();
  if (!outputMuted) {
    await setOutputMuted(true);
  }
  return { outputMuted };
}

async function readOutputMuted(): Promise<boolean> {
  if (process.platform === 'darwin') {
    const out = await runOsascript(['output muted of (get volume settings)']);
    return out.trim() === 'true';
  }
  if (process.platform === 'win32') {
    const l = await loadLoudness();
    if (!l) throw new Error('SYSTEM_AUDIO_UNAVAILABLE');
    return l.getMuted();
  }
  return false;
}

async function setOutputMuted(muted: boolean, linuxSink?: LinuxSink): Promise<void> {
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
    const l = await loadLoudness();
    if (!l) throw new Error('SYSTEM_AUDIO_UNAVAILABLE');
    await l.setMuted(muted);
    return;
  }
}

type RunTool = (tool: 'wpctl' | 'pactl', args: string[]) => Promise<string>;

/** Untranslated output: pactl localizes "Mute: yes". Bounded like the other OS calls. */
let runLinuxTool: RunTool = (tool, args) =>
  new Promise((resolve, reject) => {
    execFile(
      tool,
      args,
      { timeout: 2000, maxBuffer: 64 * 1024, env: { ...process.env, LC_ALL: 'C' } },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });

/** Test seam: never touches the real sound server. */
export function setLinuxAudioToolRunnerForTesting(runner: RunTool | null): void {
  runLinuxTool = runner ?? runLinuxTool;
}

const WPCTL_DEFAULT_SINK = '@DEFAULT_AUDIO_SINK@';

export async function readLinuxDefaultSink(): Promise<LinuxSink> {
  try {
    // "id 52, type PipeWire:Interface:Node"
    const match = /^id (\d+),/.exec((await runLinuxTool('wpctl', ['inspect', WPCTL_DEFAULT_SINK])).trim());
    if (match) return { tool: 'wpctl', id: match[1] };
  } catch {
    // Fall back to PulseAudio below.
  }
  try {
    const name = (await runLinuxTool('pactl', ['get-default-sink'])).trim();
    if (/^[^\s@]+$/.test(name)) return { tool: 'pactl', name };
  } catch {
    // Reported below.
  }
  throw new Error('SYSTEM_AUDIO_UNAVAILABLE');
}

export async function readLinuxSinkMuted(sink: LinuxSink): Promise<boolean> {
  if (sink.tool === 'wpctl') {
    // "Volume: 0.40" or "Volume: 0.40 [MUTED]"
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
