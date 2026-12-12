import {
  existsSync,
  readlinkSync,
  statSync,
} from 'node:fs';
import path from 'node:path';

function joinForPlatform(dir: string, basename: string): string {
  return process.platform === 'win32' ? path.win32.join(dir, basename) : path.posix.join(dir, basename);
}

export type ShellId =
  | 'auto'
  | 'zsh'
  | 'bash'
  | 'fish'
  | 'sh'
  | 'pwsh'
  | 'powershell'
  | 'cmd'
  | 'gitbash'
  | 'wsl';

export interface ResolvedShell {
  id: Exclude<ShellId, 'auto'>;
  command: string;
  args: string[];
  displayName: string;
}

export interface AvailableShell {
  id: Exclude<ShellId, 'auto'>;
  command: string;
  displayName: string;
  isAutoDetectTarget: boolean;
}

const WIN_PATHEXT_DEFAULT = '.EXE;.CMD;.BAT';
const GIT_BASH_ARGS = ['--login', '-i'];
const MSYS_SUBSYSTEM_DIRS = new Set([
  'usr',
  'clangarm64',
  'ucrt64',
  'clang64',
  'clang32',
]);

function isMsysSubsystemDir(name: string): boolean {
  const lower = name.toLowerCase();
  return MSYS_SUBSYSTEM_DIRS.has(lower) || lower.startsWith('mingw');
}

function isAvailableWindowsAppAlias(candidate: string): boolean {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return false;
  const relative = path.win32.relative(
    path.win32.join(localAppData, 'Microsoft', 'WindowsApps'),
    candidate,
  );
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith('..\\') ||
    path.win32.isAbsolute(relative)
  ) {
    return false;
  }
  try {
    const target = path.win32.resolve(path.win32.dirname(candidate), readlinkSync(candidate));
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

function windowsPathExtensions(bin: string): string[] {
  const pathext = (process.env.PATHEXT ?? WIN_PATHEXT_DEFAULT)
    .split(';')
    .map((e) => e.toLowerCase())
    .filter(Boolean);
  const lowerBin = bin.toLowerCase();
  const hasExt = pathext.some((e) => lowerBin.endsWith(e));
  return hasExt ? [''] : ['', ...pathext];
}

function whichWindowsSync(bin: string, allowWindowsAppAliases = false): string | null {
  const exts = windowsPathExtensions(bin);
  let appAliasFallback: string | null = null;
  for (const rawDir of (process.env.PATH ?? process.env.Path ?? '').split(';')) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.win32.join(dir, bin + ext);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
      }
      if (allowWindowsAppAliases && appAliasFallback === null && isAvailableWindowsAppAlias(candidate)) {
        appAliasFallback = candidate;
      }
    }
  }
  if (allowWindowsAppAliases && !appAliasFallback && process.env.LOCALAPPDATA) {
    const alias = path.win32.join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', bin);
    if (isAvailableWindowsAppAlias(alias)) return alias;
  }
  return appAliasFallback;
}

function isWindowsUncPath(dir: string): boolean {
  return dir.startsWith('\\\\') || dir.startsWith('//');
}

function* iterWindowsPathDirs(): Generator<string> {
  for (const rawDir of (process.env.PATH ?? process.env.Path ?? '').split(';')) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!dir || isWindowsUncPath(dir)) continue;
    yield dir;
  }
}

function* iterWindowsDirFilesSync(
  dir: string,
  bin: string,
  exts: readonly string[],
  seen: Set<string>,
): Generator<string> {
  for (const ext of exts) {
    const candidate = path.win32.join(dir, bin + ext);
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      if (statSync(candidate).isFile()) {
        yield candidate;
      }
    } catch {
    }
  }
}

function whichSync(bin: string, allowWindowsAppAliases = false): string | null {
  if (process.platform === 'win32') {
    return whichWindowsSync(bin, allowWindowsAppAliases);
  }
  for (const dir of (process.env.PATH ?? '').split(':')) {
    if (!dir) continue;
    const candidate = joinForPlatform(dir, bin);
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    } catch {
    }
  }
  return null;
}

function pushUniqueWindowsCandidate(candidates: string[], seen: Set<string>, candidate: string): void {
  const key = candidate.toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  candidates.push(candidate);
}

function gitBashCandidatesFromGitExecutable(gitPath: string): string[] {
  const gitDir = path.win32.dirname(gitPath);
  const gitParentDir = path.win32.dirname(gitDir);
  const candidates: string[] = [];
  const seen = new Set<string>();
  pushUniqueWindowsCandidate(candidates, seen, path.win32.join(gitDir, 'bash.exe'));
  pushUniqueWindowsCandidate(candidates, seen, path.win32.join(gitParentDir, 'bin', 'bash.exe'));
  pushUniqueWindowsCandidate(candidates, seen, path.win32.join(gitParentDir, 'usr', 'bin', 'bash.exe'));
  if (
    path.win32.basename(gitDir).toLowerCase() === 'bin' &&
    isMsysSubsystemDir(path.win32.basename(gitParentDir))
  ) {
    const msysRoot = path.win32.dirname(gitParentDir);
    pushUniqueWindowsCandidate(candidates, seen, path.win32.join(msysRoot, 'bin', 'bash.exe'));
    pushUniqueWindowsCandidate(candidates, seen, path.win32.join(msysRoot, 'usr', 'bin', 'bash.exe'));
  }
  return candidates;
}

export function findGitBashExecutableOnWindows(): string | null {
  const gitExts = windowsPathExtensions('git.exe');
  const launcherExts = windowsPathExtensions('git-bash.exe');
  const seenCandidates = new Set<string>();
  for (const dir of iterWindowsPathDirs()) {
    for (const git of iterWindowsDirFilesSync(dir, 'git.exe', gitExts, seenCandidates)) {
      for (const c of gitBashCandidatesFromGitExecutable(git)) {
        try {
          if (existsSync(c)) return c;
        } catch {
        }
      }
    }

    for (const launcher of iterWindowsDirFilesSync(dir, 'git-bash.exe', launcherExts, seenCandidates)) {
      const launcherDir = path.win32.dirname(launcher);
      for (const c of [
        path.win32.join(launcherDir, 'bin', 'bash.exe'),
        path.win32.join(launcherDir, 'usr', 'bin', 'bash.exe'),
      ]) {
        try {
          if (existsSync(c)) return c;
        } catch {
        }
      }
    }
  }

  const defaultCandidates: string[] = [];
  const seenDefaults = new Set<string>();
  for (const envKey of ['ProgramFiles', 'ProgramFiles(x86)'] as const) {
    const root = process.env[envKey];
    if (!root) continue;
    pushUniqueWindowsCandidate(
      defaultCandidates,
      seenDefaults,
      path.win32.join(root, 'Git', 'bin', 'bash.exe'),
    );
  }
  for (const localAppData of [process.env.LOCALAPPDATA, process.env.LocalAppData]) {
    if (!localAppData) continue;
    pushUniqueWindowsCandidate(
      defaultCandidates,
      seenDefaults,
      path.win32.join(localAppData, 'Programs', 'Git', 'bin', 'bash.exe'),
    );
    pushUniqueWindowsCandidate(
      defaultCandidates,
      seenDefaults,
      path.win32.join(localAppData, 'Git', 'bin', 'bash.exe'),
    );
  }
  for (const c of defaultCandidates) {
    try {
      if (existsSync(c)) return c;
    } catch {
    }
  }
  return null;
}

export function findGitBashOnWindows(): string | null {
  const direct = whichWindowsSync('git-bash.exe');
  if (direct) return direct;
  return findGitBashExecutableOnWindows();
}

function resolveAutoDetectShellWin(): ResolvedShell {
  const pwsh = whichSync('pwsh.exe');
  if (pwsh) return { id: 'pwsh', command: pwsh, args: [], displayName: 'PowerShell' };

  const powershell = whichSync('powershell.exe');
  if (powershell)
    return {
      id: 'powershell',
      command: powershell,
      args: [],
      displayName: 'Windows PowerShell',
    };

  const cmd = process.env.COMSPEC?.trim() || 'cmd.exe';
  return { id: 'cmd', command: cmd, args: [], displayName: 'Command Prompt' };
}

function displayNameFromNixBinary(binary: string): string {
  const base = path.basename(binary).toLowerCase();
  const map: Record<string, string> = {
    zsh: 'zsh',
    bash: 'bash',
    fish: 'fish',
    sh: 'sh',
  };
  return map[base] ?? base;
}

function idFromNixBinary(binary: string): Exclude<ShellId, 'auto'> {
  const base = path.basename(binary).toLowerCase();
  if (base === 'zsh') return 'zsh';
  if (base === 'bash') return 'bash';
  if (base === 'fish') return 'fish';
  return 'sh';
}

function resolveAutoDetectShellNix(): ResolvedShell {
  const shellEnv = process.env.SHELL?.trim();
  if (shellEnv) {
    try {
      if (existsSync(shellEnv)) {
        return {
          id: idFromNixBinary(shellEnv),
          command: shellEnv,
          args: [],
          displayName: displayNameFromNixBinary(shellEnv),
        };
      }
    } catch {
    }
  }

  for (const [bin, id, name] of [
    ['/bin/zsh', 'zsh', 'zsh'],
    ['/bin/bash', 'bash', 'bash'],
    ['/bin/sh', 'sh', 'sh'],
  ] as const) {
    try {
      if (existsSync(bin)) {
        return { id, command: bin, args: [], displayName: name };
      }
    } catch {
    }
  }

  return { id: 'sh', command: '/bin/sh', args: [], displayName: 'sh' };
}

export function resolveAutoDetectShell(): ResolvedShell {
  return process.platform === 'win32' ? resolveAutoDetectShellWin() : resolveAutoDetectShellNix();
}

export function resolveShellById(id: Exclude<ShellId, 'auto'>): ResolvedShell | null {
  if (process.platform === 'win32') {
    switch (id) {
      case 'pwsh': {
        const p = whichSync('pwsh.exe', true);
        return p ? { id, command: p, args: [], displayName: 'PowerShell' } : null;
      }
      case 'powershell': {
        const p = whichSync('powershell.exe');
        return p ? { id, command: p, args: [], displayName: 'Windows PowerShell' } : null;
      }
      case 'cmd': {
        const p = process.env.COMSPEC?.trim() || 'cmd.exe';
        return { id, command: p, args: [], displayName: 'Command Prompt' };
      }
      case 'gitbash': {
        const p = findGitBashOnWindows();
        return p ? { id, command: p, args: [...GIT_BASH_ARGS], displayName: 'Git Bash' } : null;
      }
      case 'wsl': {
        const p = whichSync('wsl.exe');
        return p ? { id, command: p, args: [], displayName: 'WSL' } : null;
      }
      default:
        return null;
    }
  }
  switch (id) {
    case 'zsh': {
      const p = whichSync('zsh') ?? '/bin/zsh';
      return existsSync(p) ? { id, command: p, args: [], displayName: 'zsh' } : null;
    }
    case 'bash': {
      const p = whichSync('bash') ?? '/bin/bash';
      return existsSync(p) ? { id, command: p, args: [], displayName: 'bash' } : null;
    }
    case 'fish': {
      const p = whichSync('fish');
      return p ? { id, command: p, args: [], displayName: 'fish' } : null;
    }
    case 'sh': {
      const p = whichSync('sh') ?? '/bin/sh';
      return existsSync(p) ? { id, command: p, args: [], displayName: 'sh' } : null;
    }
    default:
      return null;
  }
}

export function resolveShellForCreate(pref: ShellId | null | undefined): ResolvedShell {
  if (pref == null || pref === 'auto') return resolveAutoDetectShell();
  return resolveShellById(pref) ?? resolveAutoDetectShell();
}

const NIX_CANDIDATES = ['zsh', 'bash', 'fish', 'sh'] as const;
const WIN_CANDIDATES = ['pwsh', 'powershell', 'cmd', 'gitbash', 'wsl'] as const;

let cachedAvailable: AvailableShell[] | null = null;

export function probeAvailableShells(): AvailableShell[] {
  if (cachedAvailable) return cachedAvailable;

  const autoTarget = resolveAutoDetectShell().id;
  const candidates: ReadonlyArray<Exclude<ShellId, 'auto'>> =
    process.platform === 'win32' ? WIN_CANDIDATES : NIX_CANDIDATES;

  const result: AvailableShell[] = [];
  for (const id of candidates) {
    const r = resolveShellById(id);
    if (r) {
      result.push({
        id: r.id,
        command: r.command,
        displayName: r.displayName,
        isAutoDetectTarget: r.id === autoTarget,
      });
    }
  }
  cachedAvailable = result;
  return result;
}

export function __resetShellProbeCacheForTesting(): void {
  cachedAvailable = null;
}
