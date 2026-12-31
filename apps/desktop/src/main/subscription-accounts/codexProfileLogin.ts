import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { renameSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { cleanProcessEnv } from '@cindy/maker-core';
import { stringify } from 'smol-toml';
import { parseCodexConfigToml } from '../maker-host/codex-config-toml.js';

const UNREACHABLE_CLI_ERROR = /time(?:d)?\s*out|timeout|network|connect|dns|unreachable|sending request|routing discovery failed|tls|certificate|proxy|offline/i;

export function classifyCodexDiagnostic(message: string): string | undefined {
  if (/error loading config|failed to (?:load|parse|read) (?:codex )?config|invalid (?:codex )?config|toml parse error/i.test(message))
    return 'codex_config_invalid';
  if (/\b(?:auth_mode\s*[:=]\s*["']?apikey|api[ _-]?key (?:authentication|mode|login)|requires chatgpt (?:login|authentication))\b/i.test(message))
    return 'codex_auth_mode_apikey';
  if (UNREACHABLE_CLI_ERROR.test(message)) return 'codex_unreachable';
  return undefined;
}

export function collectCodexDiagnostic(stderr: NodeJS.ReadableStream): () => string | undefined {
  let reason: string | undefined;
  let tail = '';
  stderr.on('data', (chunk: Buffer) => {
    const text = tail + chunk.subarray(0, 8192).toString('utf8');
    const detected = classifyCodexDiagnostic(text);
    if (detected && (!reason || reason === 'codex_unreachable')) reason = detected;
    tail = chunk.length <= 8192 ? text.slice(-160) : chunk.subarray(-160).toString('utf8');
  });
  return () => reason;
}

export function codexProfileEnv(directory: string): Record<string, string> {
  const env = { ...cleanProcessEnv() };
  const replaced = new Set([
    'CODEX_HOME',
    'CODEX_ACCESS_TOKEN',
    'CODEX_API_KEY',
    'OPENAI_API_KEY',
    'OPENAI_BASE_URL',
    'OPENAI_FEDERATION_RULE_ID',
    'OPENAI_IDENTITY_TOKEN_FILE',
    'OPENAI_WORKLOAD_IDENTITY_CONTEXT',
  ]);
  for (const key of Object.keys(env)) if (replaced.has(key.toUpperCase())) delete env[key];
  env.CODEX_HOME = directory;
  return env;
}

type LoginProxyEnv = (directory: string) => Promise<Record<string, string>>;

export async function runCodexProfileLogin(binary: string, directory: string, signal: AbortSignal,
  codexFailure: (reason: string) => Error, loginProxyEnv?: LoginProxyEnv): Promise<void> {
  const proxyEnv = await loginProxyEnv?.(directory);
  if (signal.aborted) throw new Error('login_cancelled');
  await new Promise<void>((resolve, reject) => {
    const child = spawn(binary, ['login'], {
      cwd: homedir(),
      env: { ...codexProfileEnv(directory), ...proxyEnv },
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    const diagnostic = collectCodexDiagnostic(child.stderr);
    const stop = () => child.kill();
    const timer = setTimeout(stop, 5 * 60_000);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    };
    child.once('error', (error: NodeJS.ErrnoException) => {
      cleanup();
      reject(signal.aborted ? new Error('login_cancelled')
        : codexFailure(error.code === 'ENOENT' ? 'codex_binary_missing' : 'codex_cli_exited'));
    });
    child.once('close', (code) => {
      cleanup();
      if (signal.aborted) reject(new Error('login_cancelled'));
      else if (code !== 0) reject(codexFailure(diagnostic() ?? 'login_failed'));
      else resolve();
    });
  });
}

async function readProfileFile(directory: string, name: string, codexFailure: (reason: string) => Error): Promise<Buffer | undefined> {
  return readFile(path.join(directory, name)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'EISDIR') return undefined;
    throw codexFailure('codex_config_invalid');
  });
}

async function readLoginSettings(directory: string, codexFailure: (reason: string) => Error) {
  const layers: ReturnType<typeof parseCodexConfigToml>[] = [];
  for (const name of process.platform === 'win32' ? ['config.toml', 'managed_config.toml'] : ['config.toml']) {
    const text = await readProfileFile(directory, name, codexFailure);
    try { layers.push(parseCodexConfigToml(text?.toString('utf8') ?? '')); } catch { throw codexFailure('codex_config_invalid'); }
  }
  const { cli_auth_credentials_store = 'file', forced_login_method, forced_chatgpt_workspace_id } = Object.assign({}, ...layers);
  const { respect_system_proxy, system_proxy_fallback } = Object.assign({}, ...layers.map(layer => layer.features));
  return { cli_auth_credentials_store, forced_login_method, forced_chatgpt_workspace_id, features: { respect_system_proxy, system_proxy_fallback } };
}

export const CODEX_PROFILE_LOGIN_NOTES = '换到临时目录登录时，要带上 codex login（0.180.0）会从账号目录读、缺了可能登录不上的内容：.env 里的代理和证书；config.toml 里的登录方式、工作区限制和系统代理开关；Windows 上还有同目录的 managed_config.toml，它盖过 config.toml。其余设置不影响登录，不带。';

export async function replaceCodexProfileLogin(binary: string, directory: string, signal: AbortSignal,
  codexFailure: (reason: string) => Error, confirm: (staging: string) => Promise<void>, loginProxyEnv?: LoginProxyEnv): Promise<void> {
  const settings = await readLoginSettings(directory, codexFailure);
  if (settings.cli_auth_credentials_store !== 'file') throw new Error('not_a_subscription');
  const environment = await readProfileFile(directory, '.env', codexFailure);
  const staging = path.join(directory, `cindy-login-${randomUUID()}`);
  try {
    await mkdir(staging, { recursive: true, mode: 0o700 });
    await writeFile(path.join(staging, 'config.toml'), stringify(settings), { mode: 0o600 });
    if (environment) await writeFile(path.join(staging, '.env'), environment, { mode: 0o600 });
    await runCodexProfileLogin(binary, staging, signal, codexFailure, loginProxyEnv);
    await confirm(staging);
    renameSync(path.join(staging, 'auth.json'), path.join(directory, 'auth.json'));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
