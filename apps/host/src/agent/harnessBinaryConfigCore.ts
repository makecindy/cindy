import fs from 'node:fs';
import path from 'node:path';
import claudeLatest from '../../../../tools/claude/latest.json';
import codexLatest from '../../../../tools/codex/latest.json';
import type { AgentBinaryKind } from '../../../desktop/src/main/agent-binaries/binaryStatus.js';
import { normalizeBinaryVersion } from '../../../desktop/src/main/agent-binaries/binary-version-probe.js';

const RESERVED_ENGINE_DIRS = ['claude-code', 'codex-package', 'agent-binary-downloads', 'agent-runtime'] as const;
const MANAGED_ROOT_MARKER = '.cindy-managed-engines';
const PINNED_VERSIONS: Record<'claude-code' | 'codex', string> = {
  'claude-code': (claudeLatest as { version: string }).version,
  codex: (codexLatest as { version: string }).version,
};

export type HostEngineRootResult =
  | { ok: true; root: string; custom: boolean }
  | { ok: false };

export type WindowsLocalEngineResult =
  | { configured: false }
  | { configured: true; binaryPath: string | null };

interface LocalEngineSelection {
  binary: string;
  identity: string;
  version: string;
}

function normalizeEngineRoot(value: unknown, platform: NodeJS.Platform): string {
  if (value === '') return '';
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  if (
    typeof value !== 'string'
    || !pathApi.isAbsolute(value)
    || value.includes('\0')
    || (platform === 'win32' && !/^[a-z]:[\\/]/i.test(value))
  ) {
    throw new Error('Invalid engine directory');
  }
  return pathApi.resolve(value);
}

function parseConfiguredEngineRoot(raw: string, platform: NodeJS.Platform): string {
  try {
    return normalizeEngineRoot((JSON.parse(raw) as { root?: unknown }).root, platform);
  } catch {
    return '';
  }
}

function checkOwnershipSync(root: string): boolean {
  try {
    const owned = fs.lstatSync(path.join(root, MANAGED_ROOT_MARKER), { bigint: true, throwIfNoEntry: false })?.isFile();
    if (!owned) return false;
    for (const name of RESERVED_ENGINE_DIRS) {
      const entry = fs.lstatSync(path.join(root, name), { bigint: true, throwIfNoEntry: false });
      if (entry && !entry.isDirectory()) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function lstatOrNullAsync(target: string): Promise<fs.BigIntStats | null> {
  try {
    return await fs.promises.lstat(target, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
}

async function checkOwnershipAsync(root: string): Promise<boolean> {
  try {
    const owned = (await lstatOrNullAsync(path.join(root, MANAGED_ROOT_MARKER)))?.isFile();
    if (!owned) return false;
    for (const name of RESERVED_ENGINE_DIRS) {
      const entry = await lstatOrNullAsync(path.join(root, name));
      if (entry && !entry.isDirectory()) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function resolveHostEngineRoot(
  kind: AgentBinaryKind,
  userDataDir: string,
  platform: NodeJS.Platform = process.platform,
): HostEngineRootResult {
  if (kind === 'pi') return { ok: true, root: userDataDir, custom: false };
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(userDataDir, 'managed-engine-root.json'), 'utf8');
  } catch {
    return { ok: true, root: userDataDir, custom: false };
  }
  const configured = parseConfiguredEngineRoot(raw, platform);
  if (!configured) return { ok: true, root: userDataDir, custom: false };
  return checkOwnershipSync(configured) ? { ok: true, root: configured, custom: true } : { ok: false };
}

export async function resolveHostEngineRootAsync(
  kind: AgentBinaryKind,
  userDataDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<HostEngineRootResult> {
  if (kind === 'pi') return { ok: true, root: userDataDir, custom: false };
  let raw: string;
  try {
    raw = await fs.promises.readFile(path.join(userDataDir, 'managed-engine-root.json'), 'utf8');
  } catch {
    return { ok: true, root: userDataDir, custom: false };
  }
  const configured = parseConfiguredEngineRoot(raw, platform);
  if (!configured) return { ok: true, root: userDataDir, custom: false };
  return (await checkOwnershipAsync(configured)) ? { ok: true, root: configured, custom: true } : { ok: false };
}

function parseLocalSelection(raw: string): LocalEngineSelection | null {
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof value?.binary === 'string'
      && typeof value?.version === 'string'
      && typeof value?.identity === 'string'
    ) {
      return { binary: value.binary, identity: value.identity, version: value.version };
    }
  } catch {
  }
  return null;
}

function parseVersionToken(versionOutput: string): string | null {
  const match = versionOutput.trim().match(/\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/i);
  return match?.[1] ?? null;
}

function versionSupportsPin(kind: 'claude-code' | 'codex', versionOutput: string): boolean {
  const candidate = parseVersionToken(versionOutput);
  const pinned = parseVersionToken(PINNED_VERSIONS[kind]);
  if (!candidate || !pinned || candidate.includes('-')) return false;
  const candidateCore = candidate.split(/[-+]/, 1)[0].split('.').map(Number);
  const pinnedCore = pinned.split(/[-+]/, 1)[0].split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (candidateCore[index] !== pinnedCore[index]) {
      return candidateCore[index] > pinnedCore[index];
    }
  }
  return true;
}

function isCompatibleWindowsLocalVersion(kind: 'claude-code' | 'codex', output: string): boolean {
  const match = kind === 'codex' ? /^codex-cli (\S+)$/.exec(output) : /^(\S+) \(Claude Code\)$/.exec(output);
  return !!match && !!normalizeBinaryVersion(match[1]) && versionSupportsPin(kind, match[1]);
}

function formatExecutableIdentity(stat: fs.BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function validateWindowsLocalSelectionSync(kind: 'claude-code' | 'codex', selected: LocalEngineSelection): boolean {
  if (!isCompatibleWindowsLocalVersion(kind, selected.version)) return false;
  if (!/^[a-z]:[\\/][^:]*\.exe$/i.test(selected.binary)) return false;
  try {
    fs.accessSync(selected.binary, fs.constants.X_OK);
    const file = fs.statSync(selected.binary, { bigint: true });
    return file.isFile() && formatExecutableIdentity(file) === selected.identity;
  } catch {
    return false;
  }
}

async function validateWindowsLocalSelectionAsync(
  kind: 'claude-code' | 'codex',
  selected: LocalEngineSelection,
): Promise<boolean> {
  if (!isCompatibleWindowsLocalVersion(kind, selected.version)) return false;
  if (!/^[a-z]:[\\/][^:]*\.exe$/i.test(selected.binary)) return false;
  try {
    await fs.promises.access(selected.binary, fs.constants.X_OK);
    const file = await fs.promises.stat(selected.binary, { bigint: true });
    return file.isFile() && formatExecutableIdentity(file) === selected.identity;
  } catch {
    return false;
  }
}

export function resolveWindowsLocalEngine(
  kind: AgentBinaryKind,
  userDataDir: string,
  platform: NodeJS.Platform = process.platform,
): WindowsLocalEngineResult {
  if (platform !== 'win32' || kind === 'pi') return { configured: false };
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(userDataDir, `local-${kind}.json`), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { configured: false };
    return { configured: true, binaryPath: null };
  }
  const selected = parseLocalSelection(raw);
  if (!selected || !validateWindowsLocalSelectionSync(kind, selected)) {
    return { configured: true, binaryPath: null };
  }
  return { configured: true, binaryPath: selected.binary };
}

export async function resolveWindowsLocalEngineAsync(
  kind: AgentBinaryKind,
  userDataDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<WindowsLocalEngineResult> {
  if (platform !== 'win32' || kind === 'pi') return { configured: false };
  let raw: string;
  try {
    raw = await fs.promises.readFile(path.join(userDataDir, `local-${kind}.json`), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { configured: false };
    return { configured: true, binaryPath: null };
  }
  const selected = parseLocalSelection(raw);
  if (!selected || !(await validateWindowsLocalSelectionAsync(kind, selected))) {
    return { configured: true, binaryPath: null };
  }
  return { configured: true, binaryPath: selected.binary };
}
