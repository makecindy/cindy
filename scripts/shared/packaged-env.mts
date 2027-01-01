import { existsSync } from 'node:fs';
import path from 'node:path';

function windowsSystemRoot(env: NodeJS.ProcessEnv) {
  const candidates = [
    env.SystemRoot,
    env.SYSTEMROOT,
    ...Object.entries(env)
      .filter(([key]) => key.toLowerCase() === 'systemroot')
      .map(([, value]) => value),
  ];
  for (const value of candidates) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return 'C:\\Windows';
}

export function tarExecutable(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (file: string) => boolean = existsSync,
) {
  if (platform !== 'win32') return 'tar';
  const candidate = path.win32.join(windowsSystemRoot(env), 'System32', 'tar.exe');
  return exists(candidate) ? candidate : 'tar';
}

export function isolatedEnv(home: string, base: NodeJS.ProcessEnv = process.env) {
  const env: NodeJS.ProcessEnv = { ...base, HOME: home, USERPROFILE: home, LANG: 'zh_CN.UTF-8',
    HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' };
  for (const key of ['LC_ALL', 'LC_CTYPE', 'XDT_OFFICIAL_SHARED_PROFILE', 'SSH_AUTH_SOCK', 'NODE_OPTIONS', 'NODE_PATH',
    'ELECTRON_RUN_AS_NODE', 'http_proxy', 'https_proxy', 'all_proxy', 'ALL_PROXY', 'no_proxy']) delete env[key];
  return env;
}
