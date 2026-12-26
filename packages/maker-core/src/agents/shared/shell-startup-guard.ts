import { type Dirent, readdirSync, realpathSync, statSync } from 'node:fs';
import * as nodeOs from 'node:os';
import * as nodePath from 'node:path';

type StartupLocation = { directory: string; files: readonly string[] };

const ZSH_FILES: readonly string[] = ['.zshenv', '.zprofile', '.zshrc', '.zlogin', '.zlogout']
  .flatMap((name) => [name, `${name}.zwc`]);
const HOME_FILES: readonly string[] = [
  ...ZSH_FILES,
  '.profile', '.bash_profile', '.bash_login', '.bashrc', '.bash_aliases', '.bash_logout',
  '.shrc', '.kshrc', '.mkshrc', '.cshrc', '.tcshrc', '.login', '.logout',
  '.xprofile', '.xinitrc', '.xsession', '.xsessionrc',
];
const ANY_FISH_FILE: readonly string[] = ['*.fish'];
const POWERSHELL_FILES: readonly string[] = [
  'profile.ps1', 'Microsoft.PowerShell_profile.ps1', 'Microsoft.VSCode_profile.ps1',
];
const EVERY_STARTUP_FILE: readonly string[] = [
  ...HOME_FILES, 'config.fish', ...POWERSHELL_FILES,
];
const CONVENTIONAL_HOME = /^(?:(?:[A-Za-z]:)?\/(?:Users|home|var\/home)\/[^/]+|\/root|\/var\/root)(?=\/)/;
const WILDCARD = /[*?[\]]/;

export type ShellStartupWriteContext = {
  platform: NodeJS.Platform;
  evidence: 'host' | 'lexical';
  writableRoots: readonly string[];
};

function comparablePath(path: string, platform: NodeJS.Platform): string {
  const forward = path.replace(/\\/g, '/');
  if (platform !== 'darwin' && platform !== 'win32') return forward;
  const folded = forward.normalize('NFKC').toLowerCase();
  if (platform !== 'win32') return folded;
  return folded.split('/')
    .map((part) => (/^[a-z]:$/.test(part) ? part : part.replace(/:.*$/, '').replace(/[. ]+$/, '')))
    .join('/');
}

function configLocations(directory: string): StartupLocation[] {
  return [
    { directory: `${directory}/zsh`, files: ZSH_FILES },
    { directory: `${directory}/fish`, files: ['config.fish'] },
    ...['conf.d', 'functions', 'completions'].map((name) => (
      { directory: `${directory}/fish/${name}`, files: ANY_FISH_FILE })),
    { directory: `${directory}/powershell`, files: POWERSHELL_FILES },
  ];
}

function dataLocations(directory: string): StartupLocation[] {
  return ['conf.d', 'functions', 'completions'].map((name) => (
    { directory: `${directory}/fish/vendor_${name}`, files: ANY_FISH_FILE }));
}

function homeLocations(home: string, platform: NodeJS.Platform): StartupLocation[] {
  return [
    { directory: home, files: HOME_FILES },
    ...configLocations(`${home}/.config`),
    ...dataLocations(`${home}/.local/share`),
    ...(platform === 'win32'
      ? ['PowerShell', 'WindowsPowerShell'].flatMap((name) => [`${home}/Documents/${name}`, `${home}/OneDrive/Documents/${name}`])
        .map((directory) => ({ directory, files: POWERSHELL_FILES }))
      : []),
  ];
}

function environmentLocations(): StartupLocation[] {
  const { ZDOTDIR, XDG_CONFIG_HOME, XDG_DATA_HOME } = process.env;
  return [
    ...(ZDOTDIR && nodePath.isAbsolute(ZDOTDIR) ? [{ directory: nodePath.resolve(ZDOTDIR), files: ZSH_FILES }] : []),
    ...(XDG_CONFIG_HOME && nodePath.isAbsolute(XDG_CONFIG_HOME) ? configLocations(nodePath.resolve(XDG_CONFIG_HOME)) : []),
    ...(XDG_DATA_HOME && nodePath.isAbsolute(XDG_DATA_HOME) ? dataLocations(nodePath.resolve(XDG_DATA_HOME)) : []),
  ];
}

function accountHome(): string {
  try {
    return nodeOs.userInfo().homedir;
  } catch {
    return '';
  }
}

function currentHomes(): string[] {
  return [...new Set([nodeOs.homedir(), accountHome()].flatMap((home) => {
    if (!home || !nodePath.isAbsolute(home)) return [];
    try {
      return [nodePath.resolve(home), realpathSync(home)];
    } catch {
      return [nodePath.resolve(home)];
    }
  }))];
}

function nameCouldMatch(name: string, files: readonly string[], platform: NodeJS.Platform): boolean {
  const comparable = comparablePath(name, platform);
  if (files === ANY_FISH_FILE) return comparable.endsWith('.fish') || WILDCARD.test(comparable);
  if (!WILDCARD.test(comparable)) return files.some((file) => comparablePath(file, platform) === comparable);
  if (!comparable.startsWith('.') && files.every((file) => file.startsWith('.'))) return false;
  const pattern = new RegExp(`^${comparable
    .split(/(\*+|\?|\[[^\]]*\])/)
    .map((part) => (/^\*+$/.test(part) ? '.*'
      : part === '?' || /^\[[^\]]*\]$/.test(part) ? '.'
        : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('')}$`);
  return files.some((file) => pattern.test(comparablePath(file, platform)));
}

function fileIdentity(path: string): { id: string; isFile: boolean; hasOtherNames: boolean } | null {
  try {
    const stats = statSync(path, { bigint: true, throwIfNoEntry: false });
    return stats ? {
      id: `${stats.dev}:${stats.ino}`, isFile: stats.isFile(), hasOtherNames: stats.nlink > 1n,
    } : null;
  } catch {
    return null;
  }
}

function linksToStartupFile(
  target: string,
  locations: readonly StartupLocation[],
  platform: NodeJS.Platform,
): boolean {
  const file = fileIdentity(target);
  if (file !== null && !file.isFile) return false;
  const parent = fileIdentity(nodePath.dirname(target));
  return locations.some(({ directory, files }) => {
    const location = fileIdentity(directory);
    if (location === null) return false;
    if (parent?.id === location.id && nameCouldMatch(nodePath.basename(target), files, platform)) return true;
    if (file === null) return false;
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return false;
    }
    return entries.some((entry) => (file.hasOtherNames || platform === 'win32' || entry.isSymbolicLink())
      && nameCouldMatch(entry.name, files, platform)
      && fileIdentity(nodePath.join(directory, entry.name))?.id === file.id);
  });
}

export function shellStartupWriteNeedsConsent(
  targets: readonly string[],
  { platform, evidence, writableRoots }: ShellStartupWriteContext,
): boolean {
  const homes = currentHomes();
  if (evidence === 'lexical') {
    homes.push(...targets.flatMap((target) => CONVENTIONAL_HOME.exec(target)?.[0] ?? []));
  }
  const locations = [...homes.flatMap((home) => homeLocations(home, platform)), ...environmentLocations()];
  if (targets.some((target) => {
    const slash = target.lastIndexOf('/');
    const parent = comparablePath(target.slice(0, slash), platform);
    return locations.some(({ directory, files }) => comparablePath(directory, platform) === parent
      && nameCouldMatch(target.slice(slash + 1), files, platform));
  })) return true;
  if (evidence !== 'host') return false;
  const roots = writableRoots.map((root) => `${comparablePath(root, platform).replace(/\/+$/, '')}/`);
  const writableHomes = homes.filter((home) =>
    roots.some((root) => `${comparablePath(home, platform)}/`.startsWith(root)));
  if (writableHomes.length === 0) return false;
  const linkable = [...writableHomes.flatMap((home) => homeLocations(home, platform)), ...environmentLocations()];
  return targets.some((target) => linksToStartupFile(target, linkable, platform));
}

export function isShellStartupFileName(name: string, platform: NodeJS.Platform): boolean {
  return nameCouldMatch(name, EVERY_STARTUP_FILE, platform) || comparablePath(name, platform).endsWith('.fish');
}
