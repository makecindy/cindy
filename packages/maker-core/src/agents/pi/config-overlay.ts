import { promises as fs } from 'node:fs';
import path from 'node:path';

export const PI_CONFIG_OVERLAY_DIR_NAME = 'config-overlay';
export const PI_CONFIG_OVERLAY_MAX_FILES = 32;
export const PI_CONFIG_OVERLAY_MAX_FILE_BYTES = 256 * 1024;
const MAX_FILE_NAME_LENGTH = 128;
export const PI_CONFIG_OVERLAY_LOG_LIMIT = 8;

export const PI_CONFIG_OVERLAY_RESERVED_NAMES: readonly string[] = [
  'settings.json',
  'models.json',
  'auth.json',
  'mcp.json',
  'pi-cache-compatibility.json',
  'pi-native-compat-overrides.json',
  'append-system-prompt.md',
  'system.md',
  'append_system.md',
  'agents.md',
  'agents.override.md',
  'claude.md',
  'extensions',
  'skills',
  'prompts',
  'themes',
  'sessions',
  'runtime',
  'run-tmp',
  'fork-tmp',
  'internal-extensions',
  'cindy-managed-skills',
  'bash-package-home',
  'bin',
];

export type PiConfigOverlayRejectionReason =
  | 'not-a-regular-file'
  | 'invalid-name'
  | 'reserved-name'
  | 'too-many-files'
  | 'too-large'
  | 'invalid-json'
  | 'write-failed';

export interface PiConfigOverlayEntry {
  readonly name: string;
  readonly bytes: number;
}

export interface PiConfigOverlayRejection {
  readonly name: string;
  readonly reason: PiConfigOverlayRejectionReason;
}

export interface PiConfigOverlayProjection {
  readonly entries: readonly PiConfigOverlayEntry[];
  readonly rejected: readonly PiConfigOverlayRejection[];
  readonly error?: string;
}

export function piConfigOverlayDir(agentHome: string): string {
  return path.join(agentHome, PI_CONFIG_OVERLAY_DIR_NAME);
}

function isReservedOverlayName(name: string): boolean {
  return PI_CONFIG_OVERLAY_RESERVED_NAMES.includes(name.toLowerCase());
}

function isValidOverlayFileName(name: string): boolean {
  if (name.length === 0 || name.length > MAX_FILE_NAME_LENGTH) return false;
  if (!name.toLowerCase().endsWith('.json')) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return false;
  return !isReservedOverlayName(name);
}

function isMissingPathError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

export async function projectPiConfigOverlay(
  agentHome: string,
  configHome: string,
): Promise<PiConfigOverlayProjection> {
  const sourceDir = piConfigOverlayDir(agentHome);
  let dirents;
  try {
    dirents = await fs.readdir(sourceDir, { withFileTypes: true });
  } catch (error) {
    if (isMissingPathError(error)) return { entries: [], rejected: [] };
    return {
      entries: [],
      rejected: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const entries: PiConfigOverlayEntry[] = [];
  const rejected: PiConfigOverlayRejection[] = [];
  for (const dirent of [...dirents].sort((a, b) => a.name.localeCompare(b.name))) {
    const name = dirent.name;
    if (!dirent.isFile()) {
      rejected.push({ name, reason: 'not-a-regular-file' });
      continue;
    }
    if (!isValidOverlayFileName(name)) {
      rejected.push({
        name,
        reason: isReservedOverlayName(name) ? 'reserved-name' : 'invalid-name',
      });
      continue;
    }
    if (entries.length >= PI_CONFIG_OVERLAY_MAX_FILES) {
      rejected.push({ name, reason: 'too-many-files' });
      continue;
    }
    let bytes: Buffer;
    try {
      const stat = await fs.stat(path.join(sourceDir, name));
      if (!stat.isFile()) {
        rejected.push({ name, reason: 'not-a-regular-file' });
        continue;
      }
      if (stat.size > PI_CONFIG_OVERLAY_MAX_FILE_BYTES) {
        rejected.push({ name, reason: 'too-large' });
        continue;
      }
      bytes = await fs.readFile(path.join(sourceDir, name));
    } catch {
      rejected.push({ name, reason: 'not-a-regular-file' });
      continue;
    }
    if (bytes.byteLength > PI_CONFIG_OVERLAY_MAX_FILE_BYTES) {
      rejected.push({ name, reason: 'too-large' });
      continue;
    }
    try {
      JSON.parse(bytes.toString('utf8'));
    } catch {
      rejected.push({ name, reason: 'invalid-json' });
      continue;
    }
    try {
      await fs.writeFile(path.join(configHome, name), bytes, { mode: 0o600 });
    } catch {
      rejected.push({ name, reason: 'write-failed' });
      continue;
    }
    entries.push({ name, bytes: bytes.byteLength });
  }
  return { entries, rejected };
}
