import fs from 'node:fs';
import path from 'node:path';

import { AGENT_BINARY_LAYOUT, readCachedBinaryStatus, type AgentBinaryKind } from '../../../desktop/src/main/agent-binaries/binaryStatus.js';
import { probeBinaryVersion } from '../../../desktop/src/main/agent-binaries/binary-version-probe.js';
import {
  isManagedCliKind,
  parseEnvDisabledEngines,
  readDisabledEnginesFile,
  readDisabledEnginesFileAsync,
  type ManagedCliKind,
} from '../../../desktop/src/main/agent-binaries/disabledEnginesCore.js';
import { findPreferredLocalBinary } from '../../../desktop/src/main/agent-binaries/local-version-selection.js';
import { resolveSelectedPiBinary } from '../../../desktop/src/main/agent-binaries/pi-kernel-selection.js';
import { uiText } from '../../../desktop/src/main/uiText.js';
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

type HarnessBinarySource = 'windows-local' | 'bundled' | 'custom-root' | 'managed';

interface ResolvedHarnessBinary extends HarnessBinary {
  source: HarnessBinarySource;
  customRootDir?: string;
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

async function resolveHarnessBinaryDetails(
  kind: AgentBinaryKind,
  options: { userDataDir: string; bundledCandidates: readonly string[]; platform?: NodeJS.Platform },
): Promise<ResolvedHarnessBinary> {
  const layout = AGENT_BINARY_LAYOUT[kind];
  const platform = options.platform ?? process.platform;
  if (kind === 'pi') {
    const installRoot = path.join(options.userDataDir, layout.installSubdir);
    try {
      const selected = await resolveSelectedPiBinary(installRoot, probeBinaryVersion);
      if (selected) return { binaryPath: selected, source: 'managed' };
    } catch {
      return { binaryPath: null, error: 'pi_selection_invalid', source: 'managed' };
    }
    const bundled = options.bundledCandidates.find(isExecutableFile);
    if (bundled) return { binaryPath: bundled, source: 'bundled' };
    const local = await findPreferredLocalBinary(() => installRoot, layout.binaryName, undefined, probeBinaryVersion);
    return { binaryPath: local?.binaryPath ?? null, source: 'managed' };
  }
  const localWin = resolveWindowsLocalEngine(kind, options.userDataDir, platform);
  if (localWin.configured) return { binaryPath: localWin.binaryPath, source: 'windows-local' };
  const bundled = options.bundledCandidates.find(isExecutableFile);
  if (bundled) return { binaryPath: bundled, source: 'bundled' };
  const engineRoot = resolveHostEngineRoot(kind, options.userDataDir, platform);
  if (!engineRoot.ok) return { binaryPath: null, source: 'custom-root' };
  const installRoot = path.join(engineRoot.root, layout.installSubdir);
  const local = await findPreferredLocalBinary(() => installRoot, layout.binaryName, undefined, probeBinaryVersion);
  return {
    binaryPath: local?.binaryPath ?? null,
    source: engineRoot.custom ? 'custom-root' : 'managed',
    ...(engineRoot.custom ? { customRootDir: engineRoot.root } : {}),
  };
}

export async function resolveHarnessBinaryPath(
  kind: AgentBinaryKind,
  options: { userDataDir: string; bundledCandidates: readonly string[]; platform?: NodeJS.Platform },
): Promise<HarnessBinary> {
  const resolved = await resolveHarnessBinaryDetails(kind, options);
  return resolved.error ? { binaryPath: resolved.binaryPath, error: resolved.error } : { binaryPath: resolved.binaryPath };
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

export type ResolvedHostHarnessBinaries = {
  'claude-code': boolean;
  codex: boolean;
  pi: string | null;
};

export interface HostHarnessBinaries {
  resolve(): Promise<ResolvedHostHarnessBinaries>;
  selectedPath(kind: 'pi'): string | null;
  launchPath(kind: 'claude-code' | 'codex'): string;
  status(): Record<AgentBinaryKind, boolean>;
  readStatus(): Promise<Record<AgentBinaryKind, boolean>>;
  isDisabled(kind: AgentBinaryKind): boolean;
  isPiSelectionInvalid(): boolean;
}

type ManagedCliDisabledBy = 'environment' | 'uninstalled';

function managedCliDisabledError(kind: ManagedCliKind, by: ManagedCliDisabledBy): Error {
  const name = kind === 'claude-code' ? 'Claude Code' : 'Codex';
  const reason = by === 'environment'
    ? uiText('settings.about.harnessEnvDisabledFootnote', 'Disabled by environment variable. Automatic downloads are turned off.')
    : uiText('settings.about.harnessUninstalledFootnote', 'Uninstalled from this computer. Automatic downloads are turned off.');
  return new Error(`${name} — ${reason}`);
}

export function createHostHarnessBinaries(ports: {
  userDataDir: () => string;
  harnessRoot: () => string;
  onUnavailable: (kind: AgentBinaryKind, error: 'pi_selection_invalid') => void;
  platform?: NodeJS.Platform;
  disabledEnginesEnv?: () => string | undefined;
}): HostHarnessBinaries {
  const platform = ports.platform ?? process.platform;
  const disabledEnginesEnv = ports.disabledEnginesEnv ?? (() => process.env.CINDY_DISABLED_ENGINES);
  let chosen: Record<AgentBinaryKind, ResolvedHarnessBinary> | null = null;
  let pendingUnchosenStatus: Promise<Record<AgentBinaryKind, boolean>> | null = null;
  const disabledAmong = (kind: AgentBinaryKind, uninstalled: ReadonlySet<ManagedCliKind>): ManagedCliDisabledBy | null => {
    if (!isManagedCliKind(kind)) return null;
    if (parseEnvDisabledEngines(disabledEnginesEnv()).has(kind)) return 'environment';
    return uninstalled.has(kind) ? 'uninstalled' : null;
  };
  const disabledBy = (kind: AgentBinaryKind): ManagedCliDisabledBy | null =>
    isManagedCliKind(kind) ? disabledAmong(kind, readDisabledEnginesFile(ports.userDataDir())) : null;
  const withoutDisabled = (
    status: Record<AgentBinaryKind, boolean>,
    uninstalled: ReadonlySet<ManagedCliKind>,
  ): Record<AgentBinaryKind, boolean> =>
    Object.fromEntries(HOST_HARNESS_KINDS.map(kind => [
      kind,
      status[kind] && disabledAmong(kind, uninstalled) === null,
    ])) as Record<AgentBinaryKind, boolean>;
  const isChosenReadySync = (kind: AgentBinaryKind, entry: ResolvedHarnessBinary, userDataDir: string): boolean => {
    const binary = entry.binaryPath;
    if (binary === null) return false;
    if (entry.source === 'windows-local') {
      const localWin = resolveWindowsLocalEngine(kind, userDataDir, platform);
      return localWin.configured && localWin.binaryPath === binary;
    }
    if (!isExecutableFile(binary)) return false;
    if (entry.source === 'custom-root') {
      const engineRoot = resolveHostEngineRoot(kind, userDataDir, platform);
      return engineRoot.ok && engineRoot.custom && engineRoot.root === entry.customRootDir;
    }
    return true;
  };
  const isChosenReadyAsync = async (kind: AgentBinaryKind, entry: ResolvedHarnessBinary, userDataDir: string): Promise<boolean> => {
    const binary = entry.binaryPath;
    if (binary === null) return false;
    if (entry.source === 'windows-local') {
      const localWin = await resolveWindowsLocalEngineAsync(kind, userDataDir, platform);
      return localWin.configured && localWin.binaryPath === binary;
    }
    if (!(await isExecutableFileAsync(binary))) return false;
    if (entry.source === 'custom-root') {
      const engineRoot = await resolveHostEngineRootAsync(kind, userDataDir, platform);
      return engineRoot.ok && engineRoot.custom && engineRoot.root === entry.customRootDir;
    }
    return true;
  };
  return {
    selectedPath: kind => (kind === 'pi' ? chosen?.pi.binaryPath ?? null : null),
    launchPath(kind) {
      const disabled = disabledBy(kind);
      if (disabled) throw managedCliDisabledError(kind, disabled);
      const entry = chosen?.[kind];
      const binary = entry?.binaryPath ?? null;
      if (!entry || binary === null) {
        throw new Error(`${kind} binary is not available`);
      }
      const userDataDir = ports.userDataDir();
      if (entry.source === 'windows-local') {
        const localWin = resolveWindowsLocalEngine(kind, userDataDir, platform);
        if (!localWin.configured || localWin.binaryPath !== binary) {
          throw new Error(`${kind} local executable changed or is no longer valid`);
        }
        return binary;
      }
      if (entry.source === 'custom-root') {
        const engineRoot = resolveHostEngineRoot(kind, userDataDir, platform);
        if (!engineRoot.ok || !engineRoot.custom || engineRoot.root !== entry.customRootDir) {
          throw new Error(`${kind} custom engine directory is no longer available`);
        }
      }
      if (!isExecutableFile(binary)) {
        throw new Error(`${kind} binary is not executable`);
      }
      return binary;
    },
    async resolve() {
      const userDataDir = ports.userDataDir();
      const entries = await Promise.all(HOST_HARNESS_KINDS.map(async (kind) => {
        const resolved = await resolveHarnessBinaryDetails(kind, {
          userDataDir,
          bundledCandidates: [bundledHarnessBinary(kind, ports.harnessRoot())],
          platform,
        });
        if (resolved.error) ports.onUnavailable(kind, resolved.error);
        return [kind, resolved] as const;
      }));
      chosen = Object.fromEntries(entries) as Record<AgentBinaryKind, ResolvedHarnessBinary>;
      pendingUnchosenStatus = null;
      return {
        'claude-code': chosen['claude-code'].binaryPath !== null,
        codex: chosen.codex.binaryPath !== null,
        pi: chosen.pi.binaryPath,
      };
    },
    isPiSelectionInvalid: () => chosen?.pi.error === 'pi_selection_invalid',
    isDisabled: kind => disabledBy(kind) !== null,
    status() {
      const current = chosen;
      const userDataDir = ports.userDataDir();
      return withoutDisabled(Object.fromEntries(HOST_HARNESS_KINDS.map((kind) => {
        if (current) {
          return [kind, isChosenReadySync(kind, current[kind], userDataDir)];
        }
        const localWin = resolveWindowsLocalEngine(kind, userDataDir, platform);
        if (localWin.configured) return [kind, localWin.binaryPath !== null];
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
      })) as Record<AgentBinaryKind, boolean>, readDisabledEnginesFile(userDataDir));
    },
    async readStatus() {
      while (true) {
        const current = chosen;
        if (current) {
          const userDataDir = ports.userDataDir();
          const [entries, uninstalled] = await Promise.all([
            Promise.all(HOST_HARNESS_KINDS.map(async (kind) => [
              kind,
              await isChosenReadyAsync(kind, current[kind], userDataDir),
            ] as const)),
            readDisabledEnginesFileAsync(userDataDir),
          ]);
          if (chosen === current) {
            return withoutDisabled(Object.fromEntries(entries) as Record<AgentBinaryKind, boolean>, uninstalled);
          }
          continue;
        }
        if (!pendingUnchosenStatus) {
          const userDataDir = ports.userDataDir();
          const harnessRoot = ports.harnessRoot();
          const inFlight = Promise.all([
            Promise.all(
              HOST_HARNESS_KINDS.map(async (kind) => [kind, await isBinaryReadyAsync(kind, userDataDir, harnessRoot, platform)] as const),
            ),
            readDisabledEnginesFileAsync(userDataDir),
          ]).then(([entries, uninstalled]) => withoutDisabled(Object.fromEntries(entries) as Record<AgentBinaryKind, boolean>, uninstalled))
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
