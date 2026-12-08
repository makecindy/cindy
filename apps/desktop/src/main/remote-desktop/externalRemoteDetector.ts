import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ExternalRemoteProviderId } from '../../shared/awayGuard';

const exec = promisify(execFile);

const APPLE_SCREEN_SHARING_PORT = 5900;
const PROBE_TIMEOUT_MS = 3_000;
const PROBE_MAX_BUFFER_BYTES = 1024 * 1024;

export const EXTERNAL_REMOTE_CONFIRM_SAMPLES = 2;
export const EXTERNAL_REMOTE_SETTLE_MS = 3_000;

export interface TcpSocketEntry {
  proto: string;
  localPort: number;
  state: string;
}

export interface ExternalRemoteProbeContext {
  processes: readonly string[];
  tcpConnections: readonly TcpSocketEntry[];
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

const RUSTDESK_MAC_BINARY_RE = /^\/(?:[^\0]*\/)?RustDesk\.app\/Contents\/MacOS\/RustDesk(?=\s|$)/;
const RUSTDESK_CM_FLAG_RE = /(?:^|\s)--cm(?:\s|$)/;

export function parsePsArgsOutput(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function parseNetstatPort(endpoint: string): number | null {
  const dotIndex = endpoint.lastIndexOf('.');
  const colonIndex = endpoint.lastIndexOf(':');
  const separatorIndex = Math.max(dotIndex, colonIndex);
  if (separatorIndex < 0 || separatorIndex === endpoint.length - 1) return null;
  const rawPort = endpoint.slice(separatorIndex + 1);
  if (!/^\d+$/.test(rawPort)) return null;
  const port = Number(rawPort);
  return Number.isSafeInteger(port) && port > 0 && port <= 65535 ? port : null;
}

export function parseNetstatTcpOutput(stdout: string): TcpSocketEntry[] {
  const entries: TcpSocketEntry[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('tcp')) continue;
    const fields = line.split(/\s+/);
    if (fields.length < 6) continue;
    const [proto, , , localAddress, , state] = fields;
    if (!proto || !localAddress || !state) continue;
    const localPort = parseNetstatPort(localAddress);
    if (localPort === null) continue;
    entries.push({ proto, localPort, state });
  }
  return entries;
}

function executableBasename(commandLine: string): string | null {
  const trimmed = commandLine.trim();
  if (!trimmed) return null;
  const appMatch = trimmed.match(/^(\/[^\0]*?\.(?:app|bundle)\/Contents\/(?:MacOS|Helpers)\/[^\s]+)(?:\s|$)/);
  const firstToken = appMatch?.[1] ?? trimmed.split(/\s+/, 1)[0];
  if (!firstToken) return null;
  const slashIndex = firstToken.lastIndexOf('/');
  return slashIndex >= 0 ? firstToken.slice(slashIndex + 1) : firstToken;
}

export function hasAppleScreenSharingProcess(processes: readonly string[]): boolean {
  return processes.some((commandLine) => {
    const basename = executableBasename(commandLine);
    return basename !== null && APPLE_SCREEN_SHARING_EXECUTABLES.has(basename);
  });
}

export function hasEstablishedLocalTcpPort(
  tcpConnections: readonly TcpSocketEntry[],
  port: number,
): boolean {
  return tcpConnections.some(
    (entry) => entry.localPort === port && entry.state.toUpperCase() === 'ESTABLISHED',
  );
}

export function hasRustDeskConnectionManager(processes: readonly string[]): boolean {
  return processes.some((commandLine) => {
    const match = RUSTDESK_MAC_BINARY_RE.exec(commandLine);
    if (!match) return false;
    const remainder = commandLine.slice(match[0].length);
    return RUSTDESK_CM_FLAG_RE.test(remainder);
  });
}

export const appleScreenSharingProbe: ExternalRemoteProviderProbe = {
  id: 'apple-screen-sharing',
  detect(context) {
    return (
      hasAppleScreenSharingProcess(context.processes) &&
      hasEstablishedLocalTcpPort(context.tcpConnections, APPLE_SCREEN_SHARING_PORT)
    );
  },
};

export const rustDeskProbe: ExternalRemoteProviderProbe = {
  id: 'rustdesk',
  detect(context) {
    return hasRustDeskConnectionManager(context.processes);
  },
};

export const MACOS_EXTERNAL_REMOTE_PROBES: readonly ExternalRemoteProviderProbe[] = [
  appleScreenSharingProbe,
  rustDeskProbe,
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
  const { stdout } = await exec(file, [...args], {
    timeout: PROBE_TIMEOUT_MS,
    maxBuffer: PROBE_MAX_BUFFER_BYTES,
  });
  return stdout;
};

export async function probeMacExternalRemoteSessions(
  runCommand: ExternalRemoteCommandRunner = defaultMacCommandRunner,
  probes: readonly ExternalRemoteProviderProbe[] = MACOS_EXTERNAL_REMOTE_PROBES,
): Promise<ExternalRemoteProviderId[]> {
  const [psStdout, netstatStdout] = await Promise.all([
    runCommand('/bin/ps', ['-axo', 'args=']),
    runCommand('/usr/sbin/netstat', ['-an', '-p', 'tcp']),
  ]);
  return detectExternalRemoteSessions(
    {
      processes: parsePsArgsOutput(psStdout),
      tcpConnections: parseNetstatTcpOutput(netstatStdout),
    },
    probes,
  );
}

export interface ExternalRemoteWatcherDeps {
  enabled(): boolean;
  screenLocked(): boolean;
  cindyRemoteActive(): boolean;
  msSinceOwnerInput(): number | null;
  probe(): Promise<readonly ExternalRemoteProviderId[]>;
  cover(): Promise<void>;
  onCoverFailure(error: unknown): void;
  now(): number;
  log(event: string, detail?: Record<string, unknown>): void;
  confirmSamples?: number;
  settleMs?: number;
}

interface PendingDisconnect {
  detectedAt: number;
  lastObservedSince: number | null;
  providers: readonly ExternalRemoteProviderId[];
}

function readFiniteIdleMs(value: number | null): number | null {
  return value !== null && Number.isFinite(value) && value >= 0 ? value : null;
}

export class ExternalRemoteSessionWatcher {
  private ticking = false;
  private generation = 0;
  private consecutiveActive = 0;
  private confirmedActive = false;
  private lastActiveProviders: readonly ExternalRemoteProviderId[] = [];
  private pendingDisconnect: PendingDisconnect | null = null;
  private probeFailureLogged = false;

  constructor(private readonly deps: ExternalRemoteWatcherDeps) {}

  get activeProviders(): readonly ExternalRemoteProviderId[] {
    return this.confirmedActive ? this.lastActiveProviders : [];
  }

  private clearSessionState(): void {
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
      await this.evaluate();
    } finally {
      this.ticking = false;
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
    let providers: readonly ExternalRemoteProviderId[];
    try {
      providers = await this.deps.probe();
      this.probeFailureLogged = false;
    } catch (error) {
      if (!this.probeFailureLogged) {
        this.probeFailureLogged = true;
        this.deps.log('external remote probe failed', {
          error: error instanceof Error ? error.message : String(error),
        });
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

    if (providers.length > 0) {
      if (this.pendingDisconnect) {
        this.pendingDisconnect = null;
        this.confirmedActive = true;
        this.deps.log('external remote session reconnected', { providers });
      }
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
      this.pendingDisconnect = {
        detectedAt: now,
        lastObservedSince: readFiniteIdleMs(this.deps.msSinceOwnerInput()),
        providers: disconnectedProviders,
      };
      this.deps.log('external remote session disconnected', {
        providers: disconnectedProviders,
      });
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
      const elapsedWholeSecondsMs =
        Math.floor(Math.max(0, now - this.pendingDisconnect.detectedAt) / 1000) * 1000;
      const idleDropped =
        this.pendingDisconnect.lastObservedSince !== null &&
        sinceInput < this.pendingDisconnect.lastObservedSince;
      const inputAfterDisconnect =
        elapsedWholeSecondsMs > 0 && sinceInput < elapsedWholeSecondsMs;
      if (idleDropped || inputAfterDisconnect) {
        const skippedProviders = this.pendingDisconnect.providers;
        this.pendingDisconnect = null;
        this.deps.log('external remote cover skipped', {
          reason: 'local-input-active',
          providers: skippedProviders,
        });
        return;
      }
      this.pendingDisconnect.lastObservedSince = sinceInput;
    }

    if (now - this.pendingDisconnect.detectedAt < settleMs) return;

    const pending = this.pendingDisconnect;
    this.pendingDisconnect = null;

    try {
      await this.deps.cover();
      this.deps.log('external remote disconnect covered', { providers: pending.providers });
    } catch (error) {
      this.deps.log('external remote cover failed', {
        providers: pending.providers,
        error: error instanceof Error ? error.message : String(error),
      });
      this.deps.onCoverFailure(error);
    }
  }
}
