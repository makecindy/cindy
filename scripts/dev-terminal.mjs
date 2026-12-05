#!/usr/bin/env node
/**
 * Launch a declared repository dev script in a dedicated macOS terminal tab
 * (Ghostty when installed, or Terminal.app fallback via CINDY_DEV_TERMINAL).
 *
 * Usage:
 *   pnpm dev:terminal <script> [args...]
 *   pnpm dev:terminal --title "My Tab" <script> [args...]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DETACH_TERMINAL_ARG,
  darwinDetachedTerminalGuardPrefix,
  darwinEnvPrefix,
  darwinStaleCliProxyBridgeUnset,
  darwinStaleDevEnvUnset,
  devEnvPrefix,
  hasDetachTerminalEnv,
  hasInteractiveTty,
  launchDarwinDevTerminal,
  shellSingleQuote,
} from './restart-desktop-remote.mjs';
import { resolvePnpmInvocation, usablePnpmExecPath } from './shared/pnpm-invocation.mjs';

const defaultRootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SAFE_EXPO_PUBLIC_ENV_KEY_RE = /^EXPO_PUBLIC_[A-Z0-9_]+$/;
const HOST_PROFILE_ENV_KEYS = [
  'CINDY_HOST_DATA_DIR', 'CINDY_HOST_APP_DATA_DIR', 'CINDY_HOST_REGION', 'CINDY_HOST_OWNER', 'APPDATA',
];

export function extractDetachTerminalArg(argv = []) {
  let detachTerminal = false;
  const passthrough = [];
  for (const arg of argv) {
    if (arg === DETACH_TERMINAL_ARG) {
      detachTerminal = true;
      continue;
    }
    passthrough.push(arg);
  }
  if (detachTerminal && passthrough.length === 1 && passthrough[0] === '--') {
    passthrough.length = 0;
  }
  return { detachTerminal, passthrough };
}

export function parseDevTerminalCliArgs(argv = []) {
  let title = '';
  let scriptName = '';
  const scriptArgs = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!scriptName) {
      if (arg === '--') {
        continue;
      }
      if (arg === '--title') {
        const value = argv[index + 1];
        if (!value || !value.trim() || value.startsWith('--')) {
          throw new Error('--title requires a non-empty value');
        }
        title = value.trim();
        index += 1;
        continue;
      }
      if (arg.startsWith('--title=')) {
        const value = arg.slice('--title='.length).trim();
        if (!value) throw new Error('--title requires a non-empty value');
        title = value;
        continue;
      }
      if (arg === '--help' || arg === '-h') {
        return { help: true, title: '', scriptName: '', scriptArgs: [] };
      }
      if (arg.startsWith('-')) {
        throw new Error(`Unknown dev:terminal option: ${arg}`);
      }
      scriptName = arg;
      continue;
    }
    if (scriptArgs.length === 0 && arg === '--') {
      continue;
    }
    scriptArgs.push(arg);
  }

  return { help: false, title, scriptName, scriptArgs };
}

export function resolveRootPackageScript(rootDir, scriptName) {
  if (!scriptName || typeof scriptName !== 'string') {
    throw new Error('dev:terminal requires a root package.json script name (for example: pnpm dev:terminal dev:host)');
  }
  if (scriptName === 'dev:terminal') {
    throw new Error('dev:terminal cannot recursively launch itself');
  }
  const pkgPath = path.join(rootDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const scripts = pkg?.scripts;
  if (!scripts || !Object.prototype.hasOwnProperty.call(scripts, scriptName)) {
    throw new Error(`Unknown root package.json script: "${scriptName}"`);
  }
  return scripts[scriptName];
}

function normalizePosixRoot(rootDir) {
  return path.posix.resolve(String(rootDir ?? defaultRootDir).replaceAll('\\', '/'));
}

export function formatDevTerminalTabTitle({ rootDir = defaultRootDir, label = '' } = {}) {
  const parts = ['Cindy Dev'];
  const checkoutName = path.posix.basename(normalizePosixRoot(rootDir));
  if (checkoutName) parts.push(checkoutName);
  const cleanLabel = String(label ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  if (cleanLabel) parts.push(cleanLabel);
  return parts.join(' · ').replace(/[\r\n\t]+/g, ' ').trim();
}

function extraMobileEnvPrefix(env = {}) {
  const parts = [];
  for (const [key, value] of Object.entries(env)) {
    if (!SAFE_EXPO_PUBLIC_ENV_KEY_RE.test(key) || typeof value !== 'string' || value === '') continue;
    parts.push(`${key}=${shellSingleQuote(value)}`);
  }
  return parts.length > 0 ? `${parts.join(' ')} ` : '';
}

export function buildDarwinDetachedPnpmCommand({
  rootDir = defaultRootDir,
  scriptName,
  scriptArgs = [],
  env = process.env,
  existsSync = fs.existsSync,
} = {}) {
  const normalizedArgs = scriptArgs[0] === '--' ? scriptArgs.slice(1) : scriptArgs;
  const pnpmArgs = ['run', scriptName, ...normalizedArgs];
  const invocation = resolvePnpmInvocation(pnpmArgs, {
    npmExecPath: usablePnpmExecPath(env.npm_execpath, existsSync),
    platform: 'darwin',
  });
  const quotedInvocation = [invocation.command, ...invocation.args]
    .map((part) => shellSingleQuote(String(part)))
    .join(' ');
  const posixRoot = normalizePosixRoot(rootDir);
  const hostKeys = scriptName === 'dev:host' ? HOST_PROFILE_ENV_KEYS : [];
  const staleHostKeys = hostKeys.filter((key) => typeof env[key] !== 'string');
  const hostUnset = staleHostKeys.length ? `unset ${staleHostKeys.join(' ')}; ` : '';
  const hostPrefix = hostKeys.filter((key) => typeof env[key] === 'string')
    .map((key) => `${key}=${shellSingleQuote(env[key])} `).join('');
  const exitGuard = 'exitCode=$?; if [ "$exitCode" -ne 0 ] && [ "$exitCode" -ne 130 ] && [ "$exitCode" -ne 143 ]; then printf \'\\n[dev:terminal] exited with code %s. Press Enter to close...\\n\' "$exitCode"; read -r _ </dev/tty || true; fi; exit $exitCode';
  return `${darwinEnvPrefix(env)}${darwinDetachedTerminalGuardPrefix()}${darwinStaleDevEnvUnset(env)}${darwinStaleCliProxyBridgeUnset()}${hostUnset}cd ${shellSingleQuote(posixRoot)} && ${devEnvPrefix(env, 'darwin')}${hostPrefix}${extraMobileEnvPrefix(env)}${quotedInvocation}; ${exitGuard}`;
}

/**
 * Opt-in helper for manual macOS dev entrypoints (`dev:host`, `mobile:sim:start`, etc.).
 * Detaches into a named Ghostty / Terminal.app tab when `--detach-terminal` is passed
 * explicitly, or when `CINDY_DEV_TERMINAL_DETACH=1` is set in an interactive human shell
 * (headless callers such as `mobile:sim:up` stay inline so their child-exit supervision works).
 */
export function maybeDetachDevCommandInDarwinTerminal({
  scriptName,
  label = scriptName,
  rootDir = defaultRootDir,
  argv = [],
  env = process.env,
  platform = process.platform,
  stdinIsTTY = process.stdin.isTTY,
  stdoutIsTTY = process.stdout.isTTY,
  launcher = launchDarwinDevTerminal,
  existsSync = fs.existsSync,
  logger = console,
} = {}) {
  const { detachTerminal, passthrough } = extractDetachTerminalArg(argv);
  const envRequested = hasDetachTerminalEnv(env) && hasInteractiveTty({ stdinIsTTY, stdoutIsTTY, env });
  if (!detachTerminal && !envRequested) {
    return { detached: false, passthrough };
  }
  if (platform !== 'darwin') {
    if (detachTerminal) {
      logger.warn(`==> ${DETACH_TERMINAL_ARG} is only supported on macOS for ${scriptName}; running in current terminal.`);
    }
    return { detached: false, passthrough };
  }
  resolveRootPackageScript(rootDir, scriptName);
  const command = buildDarwinDetachedPnpmCommand({
    rootDir,
    scriptName,
    scriptArgs: passthrough,
    env,
    existsSync,
  });
  const tabTitle = formatDevTerminalTabTitle({ rootDir, label });
  const result = launcher(command, {
    rootDir,
    env,
    tabTitle,
    label,
    existsSync,
    logger,
  });
  return { detached: true, passthrough, result };
}

function printUsage() {
  console.log('Usage: pnpm dev:terminal [--title <name>] <root-script> [args...]');
  console.log('Examples:');
  console.log('  pnpm dev:terminal dev:desktop:remote');
  console.log('  pnpm dev:terminal dev:host');
  console.log('  pnpm dev:terminal mobile:sim:start --region=cn');
  console.log('  CINDY_DEV_TERMINAL=ghostty pnpm dev:terminal restart:desktop:remote');
}

function main() {
  const parsed = parseDevTerminalCliArgs(process.argv.slice(2));
  if (parsed.help || !parsed.scriptName) {
    printUsage();
    process.exit(parsed.help ? 0 : 2);
  }
  if (process.platform !== 'darwin') {
    throw new Error('pnpm dev:terminal currently supports macOS (Ghostty / Terminal.app) only.');
  }
  resolveRootPackageScript(defaultRootDir, parsed.scriptName);
  const command = buildDarwinDetachedPnpmCommand({
    rootDir: defaultRootDir,
    scriptName: parsed.scriptName,
    scriptArgs: parsed.scriptArgs,
    env: process.env,
  });
  const tabTitle = parsed.title || formatDevTerminalTabTitle({
    rootDir: defaultRootDir,
    label: parsed.scriptName,
  });
  launchDarwinDevTerminal(command, {
    rootDir: defaultRootDir,
    env: process.env,
    tabTitle,
    label: parsed.scriptName,
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
