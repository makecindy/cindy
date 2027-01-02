import { access, constants, readFile } from 'node:fs/promises';
import path from 'node:path';
import { CINDY_CLI_PROXY_BRIDGE_ENV_KEY, hasProxyEnvConfig, parseOutboundProxyUrl } from '@cindy/anthropic-compat-proxy';
import { ensureCliProxyBridge } from './cli-proxy-bridge.js';
import { createMakerLogger } from './logger-adapter.js';
import { resolveDesktopOutboundProxy } from './outbound-proxy-resolver.js';

const log = createMakerLogger('codex-login-proxy');
const LOGIN_PROXY_WAIT_MS = 3_000;
const CODEX_AUTH_URL = 'https://auth.openai.com/';
const LINUX_BROWSER_WITHOUT_BRIDGE = `env -u HTTPS_PROXY -u https_proxy -u ${CINDY_CLI_PROXY_BRIDGE_ENV_KEY} -u NO_PROXY -u no_proxy -u BROWSER xdg-open`;

export async function codexCliProxyEnv(): Promise<Record<string, string>> {
  if (hasProxyEnvConfig()) return {};
  const exclusions = [process.env.NO_PROXY, process.env.no_proxy, 'localhost', '127.0.0.1', '::1']
    .flatMap(value => value?.split(',') ?? []).map(entry => entry.trim()).filter(Boolean);
  const noProxy = [...new Set(exclusions)].join(',');
  const bridge = await ensureCliProxyBridge(resolveDesktopOutboundProxy);
  return {
    HTTPS_PROXY: bridge,
    https_proxy: bridge,
    [CINDY_CLI_PROXY_BRIDGE_ENV_KEY]: bridge,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  };
}

async function hasXdgOpen(): Promise<boolean> {
  const candidates = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
    .map(directory => access(path.join(directory, 'xdg-open'), constants.X_OK));
  return Promise.any(candidates).then(() => true, () => false);
}

async function resolveLoginProxyEnv(directory: string): Promise<Record<string, string>> {
  if (hasProxyEnvConfig()) return {};
  const profile = await readFile(path.join(directory, '.env'), 'utf8').catch(() => '');
  if (/^\s*(?:export\s+)?(?:(?:all|https?)_proxy|browser)\s*=/im.test(profile)) return {};
  const linux = process.platform === 'linux';
  if (linux && (process.env.BROWSER || !await hasXdgOpen())) return {};
  if (!parseOutboundProxyUrl(await resolveDesktopOutboundProxy(CODEX_AUTH_URL))) return {};
  const env = await codexCliProxyEnv();
  return linux ? { ...env, BROWSER: LINUX_BROWSER_WITHOUT_BRIDGE } : env;
}

export async function codexLoginProxyEnv(directory: string): Promise<Record<string, string>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    return await Promise.race([
      resolveLoginProxyEnv(directory),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error('proxy preparation timed out'));
        }, LOGIN_PROXY_WAIT_MS);
      }),
    ]);
  } catch {
    log.warn('Codex login continues without the proxy bridge', { reason: timedOut ? 'proxy_prepare_timeout' : 'proxy_prepare_failed' });
    return {};
  } finally {
    clearTimeout(timer);
  }
}
