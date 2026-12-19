import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

function pathFor(platform: NodeJS.Platform): typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix;
}

export function buildWin32SystemBlocklist(env: NodeJS.ProcessEnv = process.env): string[] {
  const candidates = [
    env.SystemRoot ?? 'C:\\Windows',
    env.ProgramFiles ?? 'C:\\Program Files',
    env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
    env.ProgramData ?? 'C:\\ProgramData',
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of candidates) {
    if (!c) continue;
    const key = c.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

export interface SystemBlocklistOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

export function buildSystemPathBlocklist(opts: SystemBlocklistOptions = {}): string[] {
  const platform = opts.platform ?? process.platform;
  return platform === 'win32'
    ? buildWin32SystemBlocklist(opts.env)
    : ['/etc', '/proc', '/sys', '/dev', '/root', '/var/log'];
}

export function stripWinNamespace(input: string): string {
  if (input.startsWith('\\\\?\\') || input.startsWith('\\\\.\\')) {
    const rest = input.slice(4);
    if (/^UNC\\/i.test(rest)) return '\\\\' + rest.slice(4);
    return rest;
  }
  return input;
}

export function isPathAllowedAgainst(
  filePath: string,
  blocklist: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  const p = pathFor(platform);
  const isWin = platform === 'win32';
  if (!filePath) return false;
  const canonicalInput = isWin ? stripWinNamespace(filePath) : filePath;
  if (!p.isAbsolute(canonicalInput)) return false;
  let resolved: string;
  try {
    resolved = p.resolve(p.normalize(canonicalInput));
  } catch {
    return false;
  }
  const trimSep = (s: string): string =>
    s.length > 1 && s.endsWith(p.sep) ? s.slice(0, -1) : s;
  const target = trimSep(isWin ? resolved.toLowerCase() : resolved);
  for (const blocked of blocklist) {
    const normBlocked = p.resolve(isWin ? stripWinNamespace(blocked) : blocked);
    const blockedKey = trimSep(isWin ? normBlocked.toLowerCase() : normBlocked);
    if (target === blockedKey) return false;
    if (target.startsWith(blockedKey.endsWith(p.sep) ? blockedKey : blockedKey + p.sep)) return false;
  }
  return true;
}

const CREDENTIAL_HOME_DIRS = ['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.azure'] as const;

const CREDENTIAL_HOME_FILES: readonly (readonly string[])[] = [
  ['.npmrc'],
  ['.netrc'],
  ['.git-credentials'],
  ['.pypirc'],
  ['.cargo', 'credentials.toml'],
  ['.cargo', 'credentials'],
  ['.m2', 'settings.xml'],
  ['.m2', 'settings-security.xml'],
  ['.config', 'containers', 'auth.json'],
];

export interface SensitiveMediaBlocklistOptions extends SystemBlocklistOptions {
  homeDir?: string;
  realpathSync?: (p: string) => string;
}

export function buildSensitiveMediaBlocklist(
  opts: SensitiveMediaBlocklistOptions = {},
): string[] {
  const platform = opts.platform ?? process.platform;
  const home = opts.homeDir ?? os.homedir();
  const p = pathFor(platform);
  const realpathSync =
    opts.realpathSync ?? ((target: string) => fsSync.realpathSync.native(target));

  const raw: string[] = [...buildSystemPathBlocklist({ platform, env: opts.env })];
  const pushHome = (...segs: string[]) => {
    if (home) raw.push(p.join(home, ...segs));
  };

  for (const dir of CREDENTIAL_HOME_DIRS) pushHome(dir);
  for (const segs of CREDENTIAL_HOME_FILES) pushHome(...segs);

  const envAll = opts.env ?? process.env;
  for (const redirect of [
    'CLOUDSDK_CONFIG',
    'GH_CONFIG_DIR',
    'GNUPGHOME',
    'DOCKER_CONFIG',
    'AZURE_CONFIG_DIR',
  ] as const) {
    if (envAll[redirect]) raw.push(envAll[redirect] as string);
  }
  for (const fileEnv of [
    'AWS_SHARED_CREDENTIALS_FILE',
    'AWS_CONFIG_FILE',
    'AWS_WEB_IDENTITY_TOKEN_FILE',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'AZURE_FEDERATED_TOKEN_FILE',
    'NPM_CONFIG_USERCONFIG',
    'npm_config_userconfig',
    'REGISTRY_AUTH_FILE',
  ] as const) {
    if (envAll[fileEnv]) raw.push(envAll[fileEnv] as string);
  }
  if (envAll.KUBECONFIG) {
    for (const kc of (envAll.KUBECONFIG as string).split(p.delimiter)) {
      if (kc) raw.push(kc);
    }
  }
  if (envAll.CARGO_HOME) {
    raw.push(p.join(envAll.CARGO_HOME as string, 'credentials.toml'));
    raw.push(p.join(envAll.CARGO_HOME as string, 'credentials'));
  }
  if (envAll.XDG_RUNTIME_DIR) raw.push(p.join(envAll.XDG_RUNTIME_DIR, 'containers', 'auth.json'));
  if (envAll.XDG_CONFIG_HOME) raw.push(p.join(envAll.XDG_CONFIG_HOME, 'containers', 'auth.json'));

  if (platform === 'win32') {
    const winEnv = opts.env ?? process.env;
    const pushLocalAppData = (...segs: string[]) => {
      const base = winEnv.LOCALAPPDATA;
      if (base) raw.push(p.join(base, ...segs));
      else pushHome('AppData', 'Local', ...segs);
    };
    const pushRoamingAppData = (...segs: string[]) => {
      const base = winEnv.APPDATA;
      if (base) raw.push(p.join(base, ...segs));
      else pushHome('AppData', 'Roaming', ...segs);
    };
    pushLocalAppData('Chromium', 'User Data');
    for (const chan of ['Chrome', 'Chrome Beta', 'Chrome Dev', 'Chrome SxS', 'Chrome for Testing']) {
      pushLocalAppData('Google', chan, 'User Data');
    }
    for (const chan of ['Edge', 'Edge Beta', 'Edge Dev', 'Edge SxS']) {
      pushLocalAppData('Microsoft', chan, 'User Data');
    }
    pushLocalAppData('BraveSoftware', 'Brave-Browser', 'User Data');
    pushLocalAppData('BraveSoftware', 'Brave-Browser-Beta', 'User Data');
    pushLocalAppData('Vivaldi', 'User Data');
    pushRoamingAppData('Opera Software', 'Opera Stable');
    pushRoamingAppData('Opera Software', 'Opera GX Stable');
    pushRoamingAppData('Mozilla', 'Firefox');
    pushRoamingAppData('gcloud');
    pushRoamingAppData('GitHub CLI');
    for (const store of ['Credentials', 'Protect', 'Vault']) {
      pushRoamingAppData('Microsoft', store);
      pushLocalAppData('Microsoft', store);
    }
  } else {
    raw.push('/var/root', '/var/db');
    const posixEnv = opts.env ?? process.env;
    const configBase = posixEnv.XDG_CONFIG_HOME || (home ? p.join(home, '.config') : undefined);
    const pushConfig = (...segs: string[]) => {
      if (configBase) raw.push(p.join(configBase, ...segs));
    };
    pushConfig('gcloud');
    pushHome('.config', 'gcloud');
    pushConfig('gh');
    if (platform === 'darwin') {
      pushHome('Library', 'Keychains');
      pushHome('Library', 'Cookies');
      pushHome('Library', 'Safari');
      pushHome('Library', 'Containers', 'com.apple.Safari');
      for (const rel of [
        ['Google', 'Chrome'],
        ['Google', 'Chrome Beta'],
        ['Google', 'Chrome Dev'],
        ['Google', 'Chrome Canary'],
        ['Google', 'Chrome for Testing'],
        ['Chromium'],
        ['Firefox'],
        ['Microsoft Edge'],
        ['Microsoft Edge Beta'],
        ['Microsoft Edge Dev'],
        ['Microsoft Edge Canary'],
        ['BraveSoftware', 'Brave-Browser'],
        ['BraveSoftware', 'Brave-Browser-Beta'],
        ['com.operasoftware.Opera'],
        ['com.operasoftware.OperaGX'],
        ['Vivaldi'],
      ]) {
        pushHome('Library', 'Application Support', ...rel);
      }
      raw.push('/Library/Keychains');
    } else {
      pushHome('.mozilla');
      pushHome('.local', 'share', 'keyrings');
      pushHome('.gnome2', 'keyrings');
      const chromeBases = new Set<string>();
      if (posixEnv.CHROME_CONFIG_HOME) chromeBases.add(posixEnv.CHROME_CONFIG_HOME);
      if (configBase) chromeBases.add(configBase);
      for (const base of chromeBases) {
        for (const chan of [
          'google-chrome',
          'google-chrome-beta',
          'google-chrome-unstable',
          'google-chrome-canary',
          'google-chrome-for-testing',
          'chromium',
          'microsoft-edge',
          'microsoft-edge-beta',
          'microsoft-edge-dev',
          'BraveSoftware/Brave-Browser',
          'BraveSoftware/Brave-Browser-Beta',
          'vivaldi',
          'opera',
          'opera-beta',
        ]) {
          raw.push(p.join(base, chan));
        }
      }
      if (posixEnv.CHROME_USER_DATA_DIR) raw.push(posixEnv.CHROME_USER_DATA_DIR);
      for (const flatpakId of [
        'org.mozilla.firefox',
        'org.chromium.Chromium',
        'com.google.Chrome',
        'com.microsoft.Edge',
        'com.brave.Browser',
        'com.opera.Opera',
        'com.vivaldi.Vivaldi',
      ]) {
        pushHome('.var', 'app', flatpakId);
      }
      for (const snapName of ['firefox', 'chromium', 'brave', 'opera', 'vivaldi']) {
        pushHome('snap', snapName);
      }
    }
  }

  return expandBlocklistWithRealpaths(raw, p, realpathSync);
}

function expandBlocklistWithRealpaths(
  raw: readonly string[],
  p: typeof path.posix,
  realpathSync: (target: string) => string,
): string[] {
  const out = new Set<string>();
  for (const r of raw) {
    const resolved = p.resolve(r);
    out.add(resolved);
    try {
      const real = realpathSync(resolved);
      if (real) out.add(real);
    } catch {
      const variant = realpathViaNearestAncestor(resolved, p, realpathSync);
      if (variant) out.add(variant);
    }
  }
  return [...out];
}

export interface SystemPathBlocklistRealpathOptions extends SystemBlocklistOptions {
  realpathSync?: (target: string) => string;
}

export function buildSystemPathBlocklistWithRealpaths(
  opts: SystemPathBlocklistRealpathOptions = {},
): string[] {
  const platform = opts.platform ?? process.platform;
  const p = pathFor(platform);
  const realpathSync =
    opts.realpathSync ?? ((target: string) => fsSync.realpathSync.native(target));
  return expandBlocklistWithRealpaths(
    buildSystemPathBlocklist({ platform, env: opts.env }),
    p,
    realpathSync,
  );
}

let cachedSystemPathBlocklistWithRealpaths: readonly string[] | null = null;
export function getSystemPathBlocklistWithRealpaths(): readonly string[] {
  return (cachedSystemPathBlocklistWithRealpaths ??= buildSystemPathBlocklistWithRealpaths());
}

let cachedSensitiveMediaBlocklist: readonly string[] | null = null;
export function getSensitiveMediaBlocklist(): readonly string[] {
  return (cachedSensitiveMediaBlocklist ??= buildSensitiveMediaBlocklist());
}

export function isDirectoryArchiveAllowed(
  root: string,
  blocklist: readonly string[] = getSensitiveMediaBlocklist(),
  platform: NodeJS.Platform = process.platform,
): boolean {
  const paths = platform === 'darwin' ? blocklist.map((entry) => entry.toLowerCase()) : blocklist;
  const directory = platform === 'darwin' ? root.toLowerCase() : root;
  return (
    isPathAllowedAgainst(directory, paths, platform) &&
    paths.every((entry) => isPathAllowedAgainst(entry, [directory], platform))
  );
}

function realpathViaNearestAncestor(
  resolved: string,
  p: typeof path.posix,
  realpathSync: (target: string) => string,
): string | null {
  let ancestor = p.dirname(resolved);
  const tail: string[] = [p.basename(resolved)];
  while (true) {
    try {
      const realAncestor = realpathSync(ancestor);
      const variant = p.join(realAncestor, ...tail);
      return variant === resolved ? null : variant;
    } catch {
      const parent = p.dirname(ancestor);
      if (parent === ancestor) return null;
      tail.unshift(p.basename(ancestor));
      ancestor = parent;
    }
  }
}
