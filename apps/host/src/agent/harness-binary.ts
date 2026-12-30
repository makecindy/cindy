import fs from 'node:fs';
import path from 'node:path';

import { AGENT_BINARY_LAYOUT, readCachedBinaryStatus, type AgentBinaryKind } from '../../../desktop/src/main/agent-binaries/binaryStatus.js';
import { probeBinaryVersion } from '../../../desktop/src/main/agent-binaries/binary-version-probe.js';
import { findPreferredLocalBinary } from '../../../desktop/src/main/agent-binaries/local-version-selection.js';
import { resolveSelectedPiBinary } from '../../../desktop/src/main/agent-binaries/pi-kernel-selection.js';
import {
  resolveHostEngineRoot,
  resolveHostEngineRootAsync,
  resolveWindowsLocalEngine,
  resolveWindowsLocalEngineAsync,
} from './harnessBinaryConfigCore.js';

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

async function isBinaryReadyAsync(
  kind: AgentBinaryKind,
  userDataDir: string,
  harnessRoot: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const localWin = await resolveWindowsLocalEngineAsync(kind, userDataDir, platform);
  if (localWin.configured) return localWin.binaryPath !== null;
  const devCandidate = path.resolve(bundledHarnessBinary(kind, harnessRoot));
  if (await isExecutableFileAsync(devCandidate)) return true;
  const engineRoot = await resolveHostEngineRootAsync(kind, userDataDir, platform);
  if (!engineRoot.ok) return false;
  const layout = AGENT_BINARY_LAYOUT[kind];
  const installRoot = path.join(engineRoot.root, layout.installSubdir);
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
  options: { userDataDir: string; bundledCandidates: readonly string[]; platform?: NodeJS.Platform },
): Promise<HarnessBinary> {
  const layout = AGENT_BINARY_LAYOUT[kind];
  const platform = options.platform ?? process.platform;
  if (kind === 'pi') {
    const installRoot = path.join(options.userDataDir, layout.installSubdir);
    try {
      const selected = await resolveSelectedPiBinary(installRoot, probeBinaryVersion);
      if (selected) return { binaryPath: selected };
    } catch {
      return { binaryPath: null, error: 'pi_selection_invalid' };
    }
    const bundled = options.bundledCandidates.find(isExecutableFile);
    if (bundled) return { binaryPath: bundled };
    const local = await findPreferredLocalBinary(() => installRoot, layout.binaryName, undefined, probeBinaryVersion);
    return { binaryPath: local?.binaryPath ?? null };
  }
  const localWin = resolveWindowsLocalEngine(kind, options.userDataDir, platform);
  if (localWin.configured) return { binaryPath: localWin.binaryPath };
  const bundled = options.bundledCandidates.find(isExecutableFile);
  if (bundled) return { binaryPath: bundled };
  const engineRoot = resolveHostEngineRoot(kind, options.userDataDir, platform);
  if (!engineRoot.ok) return { binaryPath: null };
  const installRoot = path.join(engineRoot.root, layout.installSubdir);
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
  platform?: NodeJS.Platform;
}): HostHarnessBinaries {
  const platform = ports.platform ?? process.platform;
  let chosen: Record<AgentBinaryKind, HarnessBinary & { customRoot?: boolean }> | null = null;
  let pendingUnchosenStatus: Promise<Record<AgentBinaryKind, boolean>> | null = null;
  return {
    selectedPath: kind => chosen?.[kind].binaryPath ?? null,
    async resolve() {
      const userDataDir = ports.userDataDir();
      const entries = await Promise.all(HOST_HARNESS_KINDS.map(async (kind) => {
        const resolved = await resolveHarnessBinaryPath(kind, {
          userDataDir,
          bundledCandidates: [bundledHarnessBinary(kind, ports.harnessRoot())],
          platform,
        });
        if (resolved.error) ports.onUnavailable(kind, resolved.error);
        const engineRoot = kind === 'pi' ? { ok: true as const, custom: false } : resolveHostEngineRoot(kind, userDataDir, platform);
        const customRoot = engineRoot.ok && engineRoot.custom && resolved.binaryPath !== null;
        return [kind, { ...resolved, customRoot }] as const;
      }));
      chosen = Object.fromEntries(entries) as Record<AgentBinaryKind, HarnessBinary & { customRoot?: boolean }>;
      pendingUnchosenStatus = null;
      return Object.fromEntries(entries.map(([kind, binary]) => [kind, binary.binaryPath])) as Record<AgentBinaryKind, string | null>;
    },
    isPiSelectionInvalid: () => chosen?.pi.error === 'pi_selection_invalid',
    status() {
      const current = chosen;
      return Object.fromEntries(HOST_HARNESS_KINDS.map((kind) => {
        const userDataDir = ports.userDataDir();
        const localWin = resolveWindowsLocalEngine(kind, userDataDir, platform);
        if (localWin.configured) return [kind, localWin.binaryPath !== null];
        if (current) {
          const binary = current[kind].binaryPath;
          if (binary === null || !isExecutableFile(binary)) return [kind, false];
          if (current[kind].customRoot && !resolveHostEngineRoot(kind, userDataDir, platform).ok) return [kind, false];
          return [kind, true];
        }
        const devCandidates = [bundledHarnessBinary(kind, ports.harnessRoot())].map((candidate) => path.resolve(candidate));
        if (devCandidates.some(isExecutableFile)) return [kind, true];
        const engineRoot = resolveHostEngineRoot(kind, userDataDir, platform);
        if (!engineRoot.ok) return [kind, false];
        const status = readCachedBinaryStatus({
          kind,
          isPackaged: false,
          userDataDir: engineRoot.root,
          devCandidates: [],
        });
        return [kind, status.binaryReady];
      })) as Record<AgentBinaryKind, boolean>;
    },
    async readStatus() {
      while (true) {
        const current = chosen;
        if (current) {
          const userDataDir = ports.userDataDir();
          const entries = await Promise.all(HOST_HARNESS_KINDS.map(async (kind) => {
            const localWin = await resolveWindowsLocalEngineAsync(kind, userDataDir, platform);
            if (localWin.configured) return [kind, localWin.binaryPath !== null] as const;
            const binary = current[kind].binaryPath;
            if (binary === null || !(await isExecutableFileAsync(binary))) return [kind, false] as const;
            if (current[kind].customRoot && !(await resolveHostEngineRootAsync(kind, userDataDir, platform)).ok) {
              return [kind, false] as const;
            }
            return [kind, true] as const;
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
            HOST_HARNESS_KINDS.map(async (kind) => [kind, await isBinaryReadyAsync(kind, userDataDir, harnessRoot, platform)] as const),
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
