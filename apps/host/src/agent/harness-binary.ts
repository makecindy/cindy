import fs from 'node:fs';
import path from 'node:path';

import { AGENT_BINARY_LAYOUT, readCachedBinaryStatus, type AgentBinaryKind } from '../../../desktop/src/main/agent-binaries/binaryStatus.js';
import { probeBinaryVersion } from '../../../desktop/src/main/agent-binaries/binary-version-probe.js';
import { findPreferredLocalBinary } from '../../../desktop/src/main/agent-binaries/local-version-selection.js';
import { resolveSelectedPiBinary } from '../../../desktop/src/main/agent-binaries/pi-kernel-selection.js';

export interface HarnessBinary {
  binaryPath: string | null;
  error?: 'pi_selection_invalid';
}

function isExecutableFile(candidate: string): boolean {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function isExecutableFileAsync(candidate: string): Promise<boolean> {
  try {
    await fs.promises.access(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function pathExistsAsync(candidate: string): Promise<boolean> {
  try {
    await fs.promises.access(candidate);
    return true;
  } catch {
    return false;
  }
}

async function isBinaryReadyAsync(kind: AgentBinaryKind, userDataDir: string, harnessRoot: string): Promise<boolean> {
  const devCandidate = path.resolve(bundledHarnessBinary(kind, harnessRoot));
  if (await isExecutableFileAsync(devCandidate)) return true;
  const layout = AGENT_BINARY_LAYOUT[kind];
  const installRoot = path.join(userDataDir, layout.installSubdir);
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(installRoot, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const binary = path.join(installRoot, entry.name, layout.binaryName);
    const verified = path.join(installRoot, entry.name, '.verified');
    if (await pathExistsAsync(binary) && await pathExistsAsync(verified)) return true;
  }
  return false;
}

export async function resolveHarnessBinaryPath(
  kind: AgentBinaryKind,
  options: { userDataDir: string; bundledCandidates: readonly string[] },
): Promise<HarnessBinary> {
  const layout = AGENT_BINARY_LAYOUT[kind];
  const installRoot = path.join(options.userDataDir, layout.installSubdir);
  if (kind === 'pi') {
    try {
      const selected = await resolveSelectedPiBinary(installRoot, probeBinaryVersion);
      if (selected) return { binaryPath: selected };
    } catch {
      return { binaryPath: null, error: 'pi_selection_invalid' };
    }
  }
  const bundled = options.bundledCandidates.find(isExecutableFile);
  if (bundled) return { binaryPath: bundled };
  const local = await findPreferredLocalBinary(() => installRoot, layout.binaryName, undefined, probeBinaryVersion);
  return { binaryPath: local?.binaryPath ?? null };
}

export const HOST_HARNESS_KINDS = ['claude-code', 'codex', 'pi'] as const;
const platformKey = `${process.platform}-${process.arch}`;

export function bundledHarnessBinary(kind: AgentBinaryKind, harnessRoot: string): string {
  const layout = kind === 'claude-code'
    ? { dir: 'claude-code-bin', file: AGENT_BINARY_LAYOUT['claude-code'].binaryName }
    : kind === 'codex'
      ? { dir: 'codex-package-bin', file: AGENT_BINARY_LAYOUT.codex.binaryName }
      : { dir: 'pi-bin', file: AGENT_BINARY_LAYOUT.pi.binaryName };
  return path.join(harnessRoot, layout.dir, platformKey, layout.file);
}

export interface HostHarnessBinaries {
  resolve(): Promise<Record<AgentBinaryKind, string | null>>;
  selectedPath(kind: AgentBinaryKind): string | null;
  status(): Record<AgentBinaryKind, boolean>;
  readStatus(): Promise<Record<AgentBinaryKind, boolean>>;
  isPiSelectionInvalid(): boolean;
}

export function createHostHarnessBinaries(ports: {
  userDataDir: () => string;
  harnessRoot: () => string;
  onUnavailable: (kind: AgentBinaryKind, error: 'pi_selection_invalid') => void;
}): HostHarnessBinaries {
  let chosen: Record<AgentBinaryKind, HarnessBinary> | null = null;
  let pendingUnchosenStatus: Promise<Record<AgentBinaryKind, boolean>> | null = null;
  return {
    selectedPath: kind => chosen?.[kind].binaryPath ?? null,
    async resolve() {
      const entries = await Promise.all(HOST_HARNESS_KINDS.map(async (kind) => {
        const resolved = await resolveHarnessBinaryPath(kind, {
          userDataDir: ports.userDataDir(),
          bundledCandidates: [bundledHarnessBinary(kind, ports.harnessRoot())],
        });
        if (resolved.error) ports.onUnavailable(kind, resolved.error);
        return [kind, resolved] as const;
      }));
      chosen = Object.fromEntries(entries) as Record<AgentBinaryKind, HarnessBinary>;
      pendingUnchosenStatus = null;
      return Object.fromEntries(entries.map(([kind, binary]) => [kind, binary.binaryPath])) as Record<AgentBinaryKind, string | null>;
    },
    isPiSelectionInvalid: () => chosen?.pi.error === 'pi_selection_invalid',
    status() {
      const current = chosen;
      return Object.fromEntries(HOST_HARNESS_KINDS.map((kind) => {
        if (current) {
          const binary = current[kind].binaryPath;
          return [kind, binary !== null && isExecutableFile(binary)];
        }
        const status = readCachedBinaryStatus({
          kind,
          isPackaged: false,
          userDataDir: ports.userDataDir(),
          devCandidates: [bundledHarnessBinary(kind, ports.harnessRoot())].map((candidate) => path.resolve(candidate)),
        });
        return [kind, status.binaryReady];
      })) as Record<AgentBinaryKind, boolean>;
    },
    async readStatus() {
      while (true) {
        const current = chosen;
        if (current) {
          const entries = await Promise.all(HOST_HARNESS_KINDS.map(async (kind) => {
            const binary = current[kind].binaryPath;
            return [kind, binary !== null && await isExecutableFileAsync(binary)] as const;
          }));
          if (chosen === current) {
            return Object.fromEntries(entries) as Record<AgentBinaryKind, boolean>;
          }
          continue;
        }
        if (!pendingUnchosenStatus) {
          const userDataDir = ports.userDataDir();
          const harnessRoot = ports.harnessRoot();
          const inFlight = Promise.all(
            HOST_HARNESS_KINDS.map(async (kind) => [kind, await isBinaryReadyAsync(kind, userDataDir, harnessRoot)] as const),
          ).then((entries) => Object.fromEntries(entries) as Record<AgentBinaryKind, boolean>)
            .finally(() => {
              if (pendingUnchosenStatus === inFlight) pendingUnchosenStatus = null;
            });
          pendingUnchosenStatus = inFlight;
        }
        const scanned = await pendingUnchosenStatus;
        if (chosen === null) return scanned;
      }
    },
  };
}
