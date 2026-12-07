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

function whichSync(bin: string, allowWindowsAppAliases = false): string | null {
  if (process.platform === 'win32') {
    const pathext = (process.env.PATHEXT ?? WIN_PATHEXT_DEFAULT)
      .split(';')
      .map((e) => e.toLowerCase())
      .filter(Boolean);
    const lowerBin = bin.toLowerCase();
    const hasExt = pathext.some((e) => lowerBin.endsWith(e));
    const exts = hasExt ? [''] : ['', ...pathext];
    let appAliasFallback: string | null = null;
    for (const dir of (process.env.PATH ?? '').split(';')) {
      if (!dir) continue;
      for (const ext of exts) {
        const candidate = joinForPlatform(dir, bin + ext);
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

function findGitBashOnWindows(): string | null {
  const direct = whichSync('git-bash.exe');
  if (direct) return direct;

  const git = whichSync('git.exe');
  if (git) {
    const gitDir = path.win32.dirname(git);
    const gitParentDir = path.win32.dirname(gitDir);
    const candidates = [
      path.win32.join(gitDir, 'bash.exe'),
      path.win32.join(gitParentDir, 'bin', 'bash.exe'),
    ];
    for (const c of candidates) {
      try {
        if (existsSync(c)) return c;
      } catch {
      }
    }
  }

  for (const envKey of ['ProgramFiles', 'ProgramFiles(x86)', 'LocalAppData']) {
    const root = process.env[envKey];
    if (!root) continue;
    const c = path.win32.join(root, 'Git', 'bin', 'bash.exe');
    try {
      if (existsSync(c)) return c;
    } catch {
    }
  }
  return null;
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
