import fs from 'node:fs';
import path from 'node:path';

export type AgentBinaryKind = 'claude-code' | 'codex' | 'pi';

export interface AgentBinaryLayout {
  installSubdir: string;
  binaryName: string;
}

export interface CachedBinaryStatus {
  binaryReady: boolean;
  binaryPath?: string;
}

export interface ReadBinaryStatusOptions {
  kind: AgentBinaryKind;
  isPackaged: boolean;
  userDataDir: string;
  devCandidates: readonly string[];
  cachedPath?: string;
  extraCandidate?: () => string | null;
}

export const AGENT_BINARY_LAYOUT: Record<AgentBinaryKind, AgentBinaryLayout> = {
  'claude-code': {
    installSubdir: 'claude-code',
    binaryName: process.platform === 'win32' ? 'claude.exe' : 'claude',
  },
  codex: {
    installSubdir: 'codex-package',
    binaryName: path.join('bin', process.platform === 'win32' ? 'codex.exe' : 'codex'),
  },
  pi: {
    installSubdir: 'pi',
    binaryName: process.platform === 'win32' ? 'pi.exe' : 'pi',
  },
};

function isExecutableFile(candidate: string): boolean {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function parseVersionDirectory(name: string): { core: number[]; prerelease: string | null } | null {
  const match = /^v?(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(name.trim());
  if (!match) return null;
  return {
    core: match[1].split('.').map(part => Number.parseInt(part, 10)),
    prerelease: match[2] ?? null,
  };
}

function compareVersionDirectoriesDesc(left: string, right: string): number {
  const parsedLeft = parseVersionDirectory(left);
  const parsedRight = parseVersionDirectory(right);
  if (parsedLeft && parsedRight) {
    const maxLen = Math.max(parsedLeft.core.length, parsedRight.core.length);
    for (let i = 0; i < maxLen; i += 1) {
      const a = parsedLeft.core[i] ?? 0;
      const b = parsedRight.core[i] ?? 0;
      if (a !== b) return b - a;
    }
    if (parsedLeft.prerelease === null && parsedRight.prerelease !== null) return -1;
    if (parsedLeft.prerelease !== null && parsedRight.prerelease === null) return 1;
    if (parsedLeft.prerelease !== null && parsedRight.prerelease !== null) {
      return parsedRight.prerelease.localeCompare(parsedLeft.prerelease, undefined, { numeric: true });
    }
    return 0;
  }
  return right.localeCompare(left, undefined, { numeric: true });
}

export function readCachedBinaryStatus(options: ReadBinaryStatusOptions): CachedBinaryStatus {
  if (options.cachedPath && isExecutableFile(options.cachedPath)) {
    return { binaryReady: true, binaryPath: options.cachedPath };
  }
  if (!options.isPackaged) {
    const devPath = options.devCandidates.find(isExecutableFile);
    if (devPath) return { binaryReady: true, binaryPath: devPath };
  }
  const extra = options.extraCandidate?.();
  if (extra) return { binaryReady: true, binaryPath: extra };

  const layout = AGENT_BINARY_LAYOUT[options.kind];
  const installRoot = path.join(options.userDataDir, layout.installSubdir);
  try {
    const verifiedDirectories = fs.readdirSync(installRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(compareVersionDirectoriesDesc);
    for (const directory of verifiedDirectories) {
      const binary = path.join(installRoot, directory, layout.binaryName);
      if (fs.existsSync(binary) && fs.existsSync(path.join(installRoot, directory, '.verified'))) {
        return { binaryReady: true, binaryPath: binary };
      }
    }
  } catch {
  }
  return { binaryReady: false };
}
