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
  evidence: 'host' | 'lexical' | 'unavailable';
  writableRoots: readonly string[];
};

function comparableWindowsPart(part: string): string {
  if (/^[a-z]:$/.test(part)) return part;
  let end = part.length;
  if (part.includes(':')) {
    const lastBreak = Math.max(part.lastIndexOf('\n'), part.lastIndexOf('\r'), part.lastIndexOf('\u2028'), part.lastIndexOf('\u2029'));
    const stream = part.indexOf(':', lastBreak + 1);
    if (stream !== -1) end = stream;
  }
  while (end > 0 && (part[end - 1] === '.' || part[end - 1] === ' ')) end--;
  return part.slice(0, end);
}

function comparablePath(path: string, platform: NodeJS.Platform): string {
  const forward = path.replace(/\\/g, '/');
  if (platform !== 'darwin' && platform !== 'win32') return forward;
  const folded = forward.normalize('NFKC').toLowerCase();
  if (platform !== 'win32') return folded;
  return folded.split('/').map(comparableWindowsPart).join('/');
}

function directoryPrefix(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === '/') end--;
  return `${path.slice(0, end)}/`;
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
  return ['conf', 'functions', 'completions'].map((name) => (
    { directory: `${directory}/fish/vendor_${name}.d`, files: ANY_FISH_FILE }));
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

function withRealPath(path: string | undefined): string[] {
  if (!path || !nodePath.isAbsolute(path)) return [];
  const absolute = nodePath.resolve(path);
  try {
    return [...new Set([absolute, realpathSync(absolute)])];
  } catch {
    return [absolute];
  }
}

function environmentLocations(): StartupLocation[] {
  const { ZDOTDIR, XDG_CONFIG_HOME, XDG_DATA_HOME } = process.env;
  return [
    ...withRealPath(ZDOTDIR).map((directory) => ({ directory, files: ZSH_FILES })),
    ...withRealPath(XDG_CONFIG_HOME).flatMap(configLocations),
    ...withRealPath(XDG_DATA_HOME).flatMap(dataLocations),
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
  return [...new Set([nodeOs.homedir(), accountHome()].flatMap(withRealPath))];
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
    if (files !== ANY_FISH_FILE) {
      return files.some((name) => fileIdentity(nodePath.join(directory, name))?.id === file.id);
    }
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
  const mayBeThisComputer = platform === process.platform && evidence !== 'unavailable';
  const homes = mayBeThisComputer ? currentHomes() : [];
  if (evidence !== 'host') {
    homes.push(...targets.flatMap((target) => CONVENTIONAL_HOME.exec(target)?.[0] ?? []));
  }
  const locations = [
    ...homes.flatMap((home) => homeLocations(home, platform)),
    ...(mayBeThisComputer ? environmentLocations() : []),
  ].map((location) => ({ ...location, comparable: comparablePath(location.directory, platform) }));
  const uniqueTargets = [...new Set(targets)];
  if (uniqueTargets.some((target) => {
    const slash = target.lastIndexOf('/');
    const parent = comparablePath(target.slice(0, slash), platform);
    return locations.some(({ comparable, files }) => comparable === parent
      && nameCouldMatch(target.slice(slash + 1), files, platform));
  })) return true;
  if (evidence !== 'host') return false;
  const roots = writableRoots.flatMap(withRealPath).map((root) => directoryPrefix(comparablePath(root, platform)));
  const writableLocations = locations.filter(({ comparable }) =>
    roots.some((root) => `${comparable}/`.startsWith(root)));
  return writableLocations.length > 0
    && uniqueTargets.some((target) => linksToStartupFile(target, writableLocations, platform));
}

export function isShellStartupFileName(name: string, platform: NodeJS.Platform): boolean {
  return nameCouldMatch(name, EVERY_STARTUP_FILE, platform) || comparablePath(name, platform).endsWith('.fish');
}
