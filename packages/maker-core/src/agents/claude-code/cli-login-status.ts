import { execFile, spawn } from 'node:child_process';
import { closeSync, fstatSync, openSync, statSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

export type ClaudeLongLivedTokenSource = 'descriptor' | 'settings';

export interface ClaudeCliLoginStatus {
  loggedIn: boolean;
  notSubscription?: true;
  authMethod?: string;
  subscriptionType?: string;
  planTier?: string;
  planDisplayName?: string;
  email?: string;
  loginExpiresAt?: string;
  longLivedToken?: ClaudeLongLivedTokenSource;
  longLivedTokenVersion?: string;
  storedLogin?: boolean;
}

export const CLAUDE_LONG_LIVED_TOKEN_FILE = 'cindy-long-lived-token';
export const CLAUDE_OAUTH_TOKEN_DESCRIPTOR_ENV = 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR';
export const CLAUDE_OAUTH_TOKEN_DESCRIPTOR = 3;

export function claudeConfigDirectory(configDir?: string): string {
  return configDir?.trim() || path.join(homedir(), '.claude');
}

export function claudeLongLivedTokenFile(
  configDir?: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform === 'win32') return undefined;
  const file = path.join(claudeConfigDirectory(configDir), CLAUDE_LONG_LIVED_TOKEN_FILE);
  try {
    const stats = statSync(file);
    return stats.isFile() && stats.size > 0 ? file : undefined;
  } catch {
    return undefined;
  }
}

export function claudeLongLivedTokenVersionFromStats(
  source: ClaudeLongLivedTokenSource,
  stats: Pick<Stats, 'dev' | 'ino' | 'size' | 'mtimeMs' | 'ctimeMs'>,
): string {
  return `${source}:${stats.dev}:${stats.ino}:${stats.size}:${Math.trunc(stats.mtimeMs)}:${Math.trunc(stats.ctimeMs)}`;
}

export function claudeLongLivedTokenFileVersion(
  source: ClaudeLongLivedTokenSource,
  configDir?: string,
): string | undefined {
  const file = path.join(
    claudeConfigDirectory(configDir),
    source === 'descriptor' ? CLAUDE_LONG_LIVED_TOKEN_FILE : 'settings.json',
  );
  try {
    const stats = statSync(file);
    return stats.isFile() && stats.size > 0 ? claudeLongLivedTokenVersionFromStats(source, stats) : undefined;
  } catch {
    return undefined;
  }
}

export const CLAUDE_CLI_STATUS_ARGS = ['auth', 'status', '--json'] as const;
const CLAUDE_CLI_TEXT_STATUS_ARGS = ['auth', 'status', '--text'] as const;
const CLAUDE_CLI_SKIP_USER_SETTINGS_ARGS = ['--setting-sources', ''] as const;

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function displayName(value: unknown): string | undefined {
  const name = optionalString(value);
  return name && name.length <= 128 && !/\p{Cc}/u.test(name) ? name : undefined;
}

function statusRecord(stdout: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(stdout.trim());
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function textDisplayName(record: Record<string, unknown>, stdout: string): string | undefined {
  const fields = new Map<string, string>();
  for (const line of stripVTControlCharacters(stdout).split(/\r?\n/)) {
    const match = /^\s*(Login method|Email|Organization):\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    if (fields.has(match[1])) return undefined;
    fields.set(match[1], match[2]);
  }
  const email = optionalString(record.email);
  const orgName = optionalString(record.orgName);
  const orgId = optionalString(record.orgId);
  if (!email || fields.get('Email') !== email || (!orgName && !orgId)) return undefined;
  const organization = fields.get('Organization');
  if (organization !== (orgName ?? orgId) &&
      !(orgName && orgId && organization === `${orgName} · ${orgId}`)) return undefined;
  const match = /^Claude (.+) account$/.exec(fields.get('Login method') ?? '');
  return match ? displayName(match[1]) : undefined;
}

function longLivedTokenSource(stdout: string): ClaudeLongLivedTokenSource | undefined {
  const sources = stripVTControlCharacters(stdout).split(/\r?\n/)
    .map(line => /^\s*Auth token:\s*(\S+)\s*$/.exec(line)?.[1])
    .filter((source): source is string => source !== undefined);
  if (sources.length !== 1) return undefined;
  if (sources[0] === CLAUDE_OAUTH_TOKEN_DESCRIPTOR_ENV) return 'descriptor';
  return sources[0] === 'CLAUDE_CODE_OAUTH_TOKEN' ? 'settings' : undefined;
}

function tokenLogin(record: Record<string, unknown>): boolean {
  const apiProvider = optionalString(record.apiProvider);
  return record.loggedIn === true && optionalString(record.authMethod) === 'oauth_token' &&
    optionalString(record.apiKeySource) === undefined &&
    (apiProvider === undefined || apiProvider === 'firstParty');
}

export function parseClaudeCliLoginStatus(stdout: string, textStdout?: string): ClaudeCliLoginStatus | null {
  const record = statusRecord(stdout);
  if (!record) return null;
  if (typeof record.loggedIn !== 'boolean') return null;
  const authMethod = optionalString(record.authMethod);
  const apiProvider = optionalString(record.apiProvider);
  if (!record.loggedIn || authMethod === 'none') return { loggedIn: false };
  if (tokenLogin(record)) {
    const source = textStdout ? longLivedTokenSource(textStdout) : undefined;
    return source ? { loggedIn: true, authMethod: 'oauth_token', longLivedToken: source }
      : { loggedIn: false, notSubscription: true };
  }
  const subscription =
    authMethod === 'claude.ai' &&
    optionalString(record.apiKeySource) === undefined &&
    (apiProvider === undefined || apiProvider === 'firstParty');
  if (!subscription) return { loggedIn: false, notSubscription: true };
  const subscriptionType = optionalString(record.subscriptionType);
  const planTier = optionalString(record.planTier);
  const planDisplayName = displayName(record.planDisplayName)
    ?? (textStdout ? textDisplayName(record, textStdout) : undefined);
  const email = optionalString(record.email);
  const expiry = optionalString(record.loginExpiresAt);
  const loginExpiresAt = expiry && expiry.length <= 64 && Number.isFinite(Date.parse(expiry))
    ? new Date(expiry).toISOString()
    : undefined;
  return {
    loggedIn: true,
    ...(authMethod ? { authMethod } : {}),
    ...(subscriptionType ? { subscriptionType } : {}),
    ...(planTier ? { planTier } : {}),
    ...(planDisplayName ? { planDisplayName } : {}),
    ...(email ? { email } : {}),
    ...(loginExpiresAt ? { loginExpiresAt } : {}),
  };
}

export interface ReadClaudeCliStatusOptions {
  binary: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  oauthTokenFile?: string;
  beforeLaunch?: () => void;
}

interface StatusLaunch {
  oauthTokenFile?: string;
  skipUserSettings?: boolean;
  onTokenVersion?: (version: string) => void;
}

export async function readClaudeCliLoginStatusBySpawn(
  options: ReadClaudeCliStatusOptions,
): Promise<ClaudeCliLoginStatus | null> {
  const deadline = Date.now() + options.timeoutMs;
  const status = await readStatusOnce(options, deadline, { oauthTokenFile: options.oauthTokenFile });
  if (!status?.longLivedToken) return status;
  let stored: ClaudeCliLoginStatus | null = null;
  try {
    const remainingMs = deadline - Date.now();
    if (remainingMs > 0) stored = await readStatusOnce(options, deadline, { skipUserSettings: true }, remainingMs);
  } catch {
  }
  if (!stored || stored.longLivedToken || stored.notSubscription) return status;
  if (!stored.loggedIn) return { ...status, storedLogin: false };
  return {
    ...status,
    storedLogin: true,
    ...(stored.subscriptionType ? { subscriptionType: stored.subscriptionType } : {}),
    ...(stored.planTier ? { planTier: stored.planTier } : {}),
    ...(stored.planDisplayName ? { planDisplayName: stored.planDisplayName } : {}),
    ...(stored.email ? { email: stored.email } : {}),
    ...(stored.loginExpiresAt ? { loginExpiresAt: stored.loginExpiresAt } : {}),
  };
}

async function readStatusOnce(
  options: ReadClaudeCliStatusOptions,
  deadline: number,
  launch: StatusLaunch,
  timeoutMs = options.timeoutMs,
): Promise<ClaudeCliLoginStatus | null> {
  const prefix = launch.skipUserSettings ? CLAUDE_CLI_SKIP_USER_SETTINGS_ARGS : [];
  let jsonDescriptorVersion: string | undefined;
  let textDescriptorVersion: string | undefined;
  const settingsVersionBefore = launch.skipUserSettings
    ? undefined : claudeLongLivedTokenFileVersion('settings', options.env.CLAUDE_CONFIG_DIR);
  const stdout = await readStatusOutput(
    { ...options, timeoutMs },
    [...prefix, ...CLAUDE_CLI_STATUS_ARGS],
    { ...launch, onTokenVersion: (version) => { jsonDescriptorVersion = version; } },
    true,
  );
  const status = parseClaudeCliLoginStatus(stdout);
  const record = statusRecord(stdout);
  const viaToken = !!record && tokenLogin(record);
  if (!viaToken && (!status?.loggedIn || status.planDisplayName || !status.email ||
      !record || (!optionalString(record.orgName) && !optionalString(record.orgId)))) return status;
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) return status;
  try {
    const text = await readStatusOutput(
      { ...options, timeoutMs: remainingMs },
      [...prefix, ...CLAUDE_CLI_TEXT_STATUS_ARGS],
      { ...launch, onTokenVersion: (version) => { textDescriptorVersion = version; } },
    );
    const parsed = parseClaudeCliLoginStatus(stdout, text);
    if (!parsed?.longLivedToken) return parsed;
    const version = parsed.longLivedToken === 'descriptor'
      ? (jsonDescriptorVersion && jsonDescriptorVersion === textDescriptorVersion ? jsonDescriptorVersion : undefined)
      : (settingsVersionBefore && settingsVersionBefore === claudeLongLivedTokenFileVersion('settings', options.env.CLAUDE_CONFIG_DIR)
        ? settingsVersionBefore : undefined);
    return version ? { ...parsed, longLivedTokenVersion: version } : parsed;
  } catch {
    return status;
  }
}

function readStatusOutput(
  options: ReadClaudeCliStatusOptions,
  args: readonly string[],
  launch: StatusLaunch = {},
  acceptErrorOutput = false,
): Promise<string> {
  options.beforeLaunch?.();
  if (launch.oauthTokenFile) {
    return readStatusOutputWithToken(options, args, launch.oauthTokenFile, acceptErrorOutput, launch.onTokenVersion);
  }
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  execFile(
    options.binary,
    [...args],
    {
      env: options.env,
      timeout: options.timeoutMs,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    },
    (error, stdout) => {
      if (typeof stdout === 'string' && stdout.trim() && (!error || acceptErrorOutput)) {
        resolve(stdout);
        return;
      }
      if (error) reject(error);
      else resolve('');
    },
  );
  return promise;
}

function readStatusOutputWithToken(
  options: ReadClaudeCliStatusOptions,
  args: readonly string[],
  oauthTokenFile: string,
  acceptErrorOutput: boolean,
  onTokenVersion?: (version: string) => void,
): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  let descriptor: number;
  try {
    descriptor = openSync(oauthTokenFile, 'r');
  } catch (error) {
    reject(error);
    return promise;
  }
  let child: ReturnType<typeof spawn>;
  try {
    onTokenVersion?.(claudeLongLivedTokenVersionFromStats('descriptor', fstatSync(descriptor)));
    child = spawn(options.binary, [...args], {
      env: { ...options.env, [CLAUDE_OAUTH_TOKEN_DESCRIPTOR_ENV]: String(CLAUDE_OAUTH_TOKEN_DESCRIPTOR) },
      stdio: ['ignore', 'pipe', 'ignore', descriptor],
      windowsHide: true,
    });
  } catch (error) {
    reject(error);
    return promise;
  } finally {
    closeSync(descriptor);
  }
  let stdout = '';
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill(); }, options.timeoutMs);
  child.stdout?.on('data', (chunk: Buffer) => {
    if (stdout.length < 1024 * 1024) stdout += chunk.toString('utf8');
  });
  child.once('error', (error) => { clearTimeout(timer); reject(error); });
  child.once('close', (code) => {
    clearTimeout(timer);
    const failed = timedOut || code !== 0;
    if (stdout.trim() && (!failed || (acceptErrorOutput && !timedOut))) resolve(stdout);
    else if (failed) reject(new Error(timedOut ? 'claude auth status timed out' : 'claude auth status failed'));
    else resolve('');
  });
  return promise;
}
