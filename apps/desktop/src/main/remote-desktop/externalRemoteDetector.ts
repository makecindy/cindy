import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseExternalRemoteAssertions } from './externalRemoteAssertions';
import type { ExternalRemoteProviderId } from '../../shared/awayGuard';

const exec = promisify(execFile);

const PROBE_TIMEOUT_MS = 3_000;
const PROBE_MAX_BUFFER_BYTES = 1024 * 1024;

export const EXTERNAL_REMOTE_CONFIRM_SAMPLES = 2;
export const EXTERNAL_REMOTE_SETTLE_MS = 3_000;

export interface ExternalRemoteProcess {
  readonly executable: string;
  readonly args: string;
}

export interface ExternalRemoteProbeContext {
  processes: readonly ExternalRemoteProcess[];
  assertions: NonNullable<ReturnType<typeof parseExternalRemoteAssertions>>;
}

export interface ExternalRemoteProviderProbe {
  readonly id: ExternalRemoteProviderId;
  detect(context: ExternalRemoteProbeContext): boolean;
}

export type ExternalRemoteCommandRunner = (
  file: string,
  args: readonly string[],
) => Promise<string>;

const APPLE_SCREEN_SHARING_EXECUTABLES = new Set([
  'screensharingd',
  'ScreensharingAgent',
  'AppleVNCServer',
]);

const RUSTDESK_MAC_BINARY_RE = /^\/(?:[^\0]*\/)?RustDesk\.app\/Contents\/MacOS\/RustDesk$/i;
const RUSTDESK_CM_FLAG_RE = /(?:^|\s)--cm(?:\s|$)/;

function parsePsPidColumn(stdout: string): Map<string, string> | null {
  if (/[\0\uFFFD]/.test(stdout)) return null;
  const entries = new Map<string, string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(.+)$/.exec(line);
    if (!match || entries.has(match[1])) return null;
    entries.set(match[1], match[2]);
  }
  return entries.size > 0 ? entries : null;
}

export function parsePsProcesses(
  commStdout: string,
  argsStdout: string,
): ExternalRemoteProcess[] | null {
  const comms = parsePsPidColumn(commStdout);
  const argss = parsePsPidColumn(argsStdout);
  if (!comms || !argss) return null;
  const processes: ExternalRemoteProcess[] = [];
  for (const [pid, executable] of comms) {
    const fullArgs = argss.get(pid);
    const args =
      fullArgs &&
      fullArgs.startsWith(executable) &&
      (fullArgs.length === executable.length || /^\s/.test(fullArgs.slice(executable.length)))
        ? fullArgs.slice(executable.length).trim()
        : '';
    processes.push({ executable, args });
  }
  return processes;
}

function executableBasename(executable: string): string | null {
  const trimmed = executable.trim();
  if (!trimmed) return null;
  const slashIndex = trimmed.lastIndexOf('/');
  return slashIndex >= 0 ? trimmed.slice(slashIndex + 1) : trimmed;
}

export function hasAppleScreenSharingProcess(
  processes: readonly ExternalRemoteProcess[],
): boolean {
  return processes.some(({ executable }) => {
    const basename = executableBasename(executable);
    return basename !== null && APPLE_SCREEN_SHARING_EXECUTABLES.has(basename);
  });
}

export function hasRustDeskConnectionManager(
  processes: readonly ExternalRemoteProcess[],
): boolean {
  return processes.some(
    ({ executable, args }) =>
      RUSTDESK_MAC_BINARY_RE.test(executable) && RUSTDESK_CM_FLAG_RE.test(args),
  );
}

export const appleScreenSharingProbe: ExternalRemoteProviderProbe = {
  id: 'apple-screen-sharing',
  detect(context) {
    return (
      hasAppleScreenSharingProcess(context.processes) &&
      context.assertions.apple && context.assertions.appleActive
    );
  },
};

export const rustDeskProbe: ExternalRemoteProviderProbe = {
  id: 'rustdesk',
  detect(context) {
    return hasRustDeskConnectionManager(context.processes);
  },
};

export const uuRemoteProbe: ExternalRemoteProviderProbe = {
  id: 'uu-remote',
  detect: ({ assertions }) => assertions.uu,
};

export const yoseiProbe: ExternalRemoteProviderProbe = {
  id: 'yosei',
  detect: ({ assertions }) => assertions.yosei,
};

export const MACOS_EXTERNAL_REMOTE_PROBES: readonly ExternalRemoteProviderProbe[] = [
  appleScreenSharingProbe,
  rustDeskProbe,
  uuRemoteProbe,
  yoseiProbe,
];

export function detectExternalRemoteSessions(
  context: ExternalRemoteProbeContext,
  probes: readonly ExternalRemoteProviderProbe[] = MACOS_EXTERNAL_REMOTE_PROBES,
): ExternalRemoteProviderId[] {
  const active: ExternalRemoteProviderId[] = [];
  for (const probe of probes) {
    if (probe.detect(context)) active.push(probe.id);
  }
  return active;
}

const defaultMacCommandRunner: ExternalRemoteCommandRunner = async (file, args) => {
  const { stdout, stderr } = await exec(file, [...args], {
    timeout: PROBE_TIMEOUT_MS,
    maxBuffer: PROBE_MAX_BUFFER_BYTES,
    env: { LC_ALL: 'C', LANG: 'C' },
  });
  if (stderr.trim()) throw new Error('External session status unavailable');
  return stdout;
};

type ExternalRemoteSample = readonly ExternalRemoteProviderId[] | 'apple-pending';

export async function probeMacExternalRemoteSessions(
  runCommand: ExternalRemoteCommandRunner = defaultMacCommandRunner,
  probes: readonly ExternalRemoteProviderProbe[] = MACOS_EXTERNAL_REMOTE_PROBES,
): Promise<ExternalRemoteSample> {
  const [commStdout, argsStdout, assertionText] = await Promise.all([
    runCommand('/bin/ps', ['-axo', 'pid=,comm=']),
    runCommand('/bin/ps', ['-axo', 'pid=,args=']),
    runCommand('/usr/bin/pmset', ['-g', 'assertions']),
  ]);
  const processes = parsePsProcesses(commStdout, argsStdout);
  const assertions = parseExternalRemoteAssertions(assertionText);
  if (!assertions || !processes) {
    throw new Error('Incomplete external session status');
  }
  if (assertions.apple && !hasAppleScreenSharingProcess(processes)) {
    throw new Error('Unconfirmed Apple screen sharing session');
  }
  const active = detectExternalRemoteSessions({ processes, assertions }, probes);
  if (assertions.apple && !assertions.appleActive && !active.length) return 'apple-pending';
  return active;
}

export interface ExternalRemoteWatcherDeps {
  enabled(): boolean;
  screenLocked(): boolean;
  cindyRemoteActive(): boolean;
  msSinceOwnerInput(): number | null;
  msSinceHidInput?(): Promise<number | null>;
  probe(): Promise<ExternalRemoteSample>;
  cover(): Promise<void>;
  protectImmediately?: boolean;
  lockOnFailure?(isCurrent: () => boolean): Promise<void>;
  onCoverFailure(error: unknown): void;
  now(): number;
  log(event: string, detail?: Record<string, unknown>): void;
  confirmSamples?: number;
  settleMs?: number;
}

interface PendingDisconnect {
  detectedAt: number;
  lastObservedSince: number | null;
  needsHidConfirmation: boolean;
  providers: readonly ExternalRemoteProviderId[];
}

function readFiniteIdleMs(value: number | null): number | null {
  return value !== null && Number.isFinite(value) && value >= 0 ? value : null;
}

async function readHidIdle(sample: () => Promise<number | null>): Promise<number | null> {
  try {
    return readFiniteIdleMs(await sample());
  } catch {
    return null;
  }
}

export class ExternalRemoteSessionWatcher {
  private ticking = false;
  private probeRequested = false;
  private generation = 0;
  private consecutiveActive = 0;
  private confirmedActive = false;
  private lastActiveProviders: readonly ExternalRemoteProviderId[] = [];
  private pendingDisconnect: PendingDisconnect | null = null;
  private lastActiveProbeStart = 0;
  private probeFailureLogged = false;

  constructor(private readonly deps: ExternalRemoteWatcherDeps) {}

  get activeProviders(): readonly ExternalRemoteProviderId[] {
    return this.confirmedActive ? this.lastActiveProviders : [];
  }

  get tracking(): boolean {
    return this.confirmedActive || this.consecutiveActive > 0;
  }

  async displaysChanged(): Promise<void> {
    if (!this.deps.protectImmediately || !this.confirmedActive) return;
    if (this.ticking) {
      this.probeRequested = true;
      return;
    }
    await this.tick();
  }

  private clearSessionState(): void {
    this.probeRequested = false;
    this.consecutiveActive = 0;
    this.confirmedActive = false;
    this.lastActiveProviders = [];
    this.pendingDisconnect = null;
  }

  screenLockedNow(): void {
    this.generation += 1;
    const hadSession =
      this.consecutiveActive > 0 || this.confirmedActive || this.pendingDisconnect !== null;
    this.clearSessionState();
    if (hadSession) {
      this.deps.log('external remote state cleared', { reason: 'locked' });
    }
  }

  reset(): void {
    this.generation += 1;
    this.clearSessionState();
    this.probeFailureLogged = false;
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    if (!this.deps.enabled()) {
      this.reset();
      return;
    }
    this.ticking = true;
    try {
      do {
        this.probeRequested = false;
        await this.evaluate();
      } while (this.probeRequested && this.confirmedActive && this.deps.enabled());
    } finally {
      this.ticking = false;
    }
  }

  private async protect(providers: readonly ExternalRemoteProviderId[], generation: number): Promise<void> {
    const current = () => this.generation === generation && this.deps.enabled() &&
      !this.deps.screenLocked() && !this.deps.cindyRemoteActive();
    if (!current()) return;
    try {
      await this.deps.cover();
      if (current()) this.deps.log('external remote disconnect covered', { providers });
    } catch (error) {
      if (!current()) return;
      this.deps.log('external remote cover failed', { providers });
      if (this.deps.protectImmediately && this.deps.lockOnFailure) {
        try {
          await this.deps.lockOnFailure(current);
          this.deps.log('external remote fallback locked', { providers });
        } catch {
          if (!current()) return;
          this.deps.log('external remote fallback lock failed', { providers });
          try {
            const sessions = await this.deps.probe();
            if (current() && sessions !== 'apple-pending' && sessions.length === 0) {
              await this.deps.cover();
              if (current()) this.deps.log('external remote disconnect covered', { providers });
              return;
            }
          } catch {
            if (!current()) return;
            this.deps.log('external remote recovery failed', { providers });
          }
        }
      }
      this.deps.onCoverFailure(error);
    }
  }

  private async evaluate(): Promise<void> {
    const confirmSamples = this.deps.confirmSamples ?? EXTERNAL_REMOTE_CONFIRM_SAMPLES;
    const settleMs = this.deps.settleMs ?? EXTERNAL_REMOTE_SETTLE_MS;

    if (this.deps.screenLocked()) {
      this.clearSessionState();
      return;
    }

    const runGeneration = this.generation;
    const sampleHid = this.deps.msSinceHidInput;
    const pendingAtStart = this.pendingDisconnect;
    let initialHidIdle: number | null = null;
    const settled = pendingAtStart && this.deps.now() - pendingAtStart.detectedAt >= settleMs;
    if (sampleHid && settled) {
      initialHidIdle = await readHidIdle(sampleHid);
      if (runGeneration !== this.generation) return;
      if (!this.deps.enabled() || this.deps.screenLocked() || this.deps.cindyRemoteActive()) {
        this.clearSessionState();
        return;
      }
    }
    const probeStart = this.deps.now();
    let providers: ExternalRemoteSample;
    try {
      providers = await this.deps.probe();
      this.probeFailureLogged = false;
    } catch {
      if (runGeneration !== this.generation) return;
      if (!this.deps.protectImmediately || !this.confirmedActive) this.clearSessionState();
      if (!this.probeFailureLogged) {
        this.probeFailureLogged = true;
        this.deps.log('external remote probe failed');
      }
      return;
    }

    if (!this.deps.enabled()) {
      this.reset();
      return;
    }
    if (runGeneration !== this.generation || this.deps.screenLocked()) {
      this.clearSessionState();
      return;
    }

    if (providers === 'apple-pending') {
      this.consecutiveActive = 0;
      if (this.pendingDisconnect) {
        this.lastActiveProviders = this.pendingDisconnect.providers;
        this.pendingDisconnect = null;
        this.confirmedActive = true;
      }
      return;
    }

    if (providers.length > 0) {
      if (this.pendingDisconnect) {
        this.pendingDisconnect = null;
        this.confirmedActive = true;
        this.deps.log('external remote session reconnected', { providers });
      }
      this.lastActiveProbeStart = probeStart;
      this.lastActiveProviders = providers;
      if (!this.confirmedActive) {
        this.consecutiveActive += 1;
        if (this.consecutiveActive >= confirmSamples) {
          this.confirmedActive = true;
          this.deps.log('external remote session active', { providers });
        }
      }
      return;
    }

    this.consecutiveActive = 0;
    const now = this.deps.now();

    if (this.confirmedActive) {
      this.confirmedActive = false;
      const disconnectedProviders = this.lastActiveProviders;
      this.lastActiveProviders = [];
      if (this.deps.screenLocked()) {
        this.deps.log('external remote disconnect ignored', {
          reason: 'locked',
          providers: disconnectedProviders,
        });
        return;
      }
      if (this.deps.cindyRemoteActive()) {
        this.deps.log('external remote disconnect ignored', {
          reason: 'cindy-remote-active',
          providers: disconnectedProviders,
        });
        return;
      }
      this.deps.log('external remote session disconnected', {
        providers: disconnectedProviders,
      });
      if (this.deps.protectImmediately) {
        this.clearSessionState();
        await this.protect(disconnectedProviders, runGeneration);
        return;
      }
      this.pendingDisconnect = {
        detectedAt: now,
        lastObservedSince: readFiniteIdleMs(this.deps.msSinceOwnerInput()),
        needsHidConfirmation: false,
        providers: disconnectedProviders,
      };
    }

    if (!this.pendingDisconnect) return;

    if (this.deps.screenLocked()) {
      this.pendingDisconnect = null;
      this.deps.log('external remote cover skipped', { reason: 'locked' });
      return;
    }
    if (this.deps.cindyRemoteActive()) {
      this.pendingDisconnect = null;
      this.deps.log('external remote cover skipped', { reason: 'cindy-remote-active' });
      return;
    }

    const sinceInput = readFiniteIdleMs(this.deps.msSinceOwnerInput());
    if (sinceInput !== null) {
      const elapsedSinceDisconnect = Math.max(0, now - this.pendingDisconnect.detectedAt);
      const idleDropped =
        this.pendingDisconnect.lastObservedSince !== null &&
        sinceInput < this.pendingDisconnect.lastObservedSince;
      const inputAfterDisconnect =
        elapsedSinceDisconnect > 0 &&
        (sampleHid ? sinceInput + 1_000 <= elapsedSinceDisconnect : sinceInput < elapsedSinceDisconnect);
      if (idleDropped || inputAfterDisconnect) {
        const pending = this.pendingDisconnect;
        if (!sampleHid || pending.providers.length !== 1 || pending.providers[0] !== 'yosei') {
          this.pendingDisconnect = null;
          this.deps.log('external remote cover skipped', {
            reason: 'local-input-active',
            providers: pending.providers,
          });
          return;
        }
        pending.needsHidConfirmation = true;
      }
      this.pendingDisconnect.lastObservedSince = sinceInput;
    }

    if (sampleHid) {
      if (!pendingAtStart || !settled) return;
      const finalHidIdle = await readHidIdle(sampleHid);
      if (runGeneration !== this.generation) return;
      if (!this.deps.enabled() || this.deps.screenLocked() || this.deps.cindyRemoteActive()) {
        this.clearSessionState();
        return;
      }
      const elapsed = this.deps.now() - this.lastActiveProbeStart;
      const finalIdle = readFiniteIdleMs(this.deps.msSinceOwnerInput());
      const uncertain = pendingAtStart.needsHidConfirmation
        ? initialHidIdle === null || finalHidIdle === null
        : finalHidIdle === null && (finalIdle === null || finalIdle <= elapsed);
      const recent = (initialHidIdle !== null && initialHidIdle <= probeStart - this.lastActiveProbeStart) ||
        (finalHidIdle !== null && finalHidIdle <= elapsed);
      if (uncertain || recent) {
        this.pendingDisconnect = null;
        this.deps.log('external remote cover skipped', {
          reason: uncertain ? 'input-unverified' : 'recent-hid-input',
          providers: pendingAtStart.providers,
        });
        return;
      }
    } else if (now - this.pendingDisconnect.detectedAt < settleMs) return;

    const pending = this.pendingDisconnect;
    this.pendingDisconnect = null;

    await this.protect(pending.providers, runGeneration);
  }
}
