import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

interface SemverApi {
  valid(version: string): string | null;
  gte(left: string, right: string): boolean;
}

const semver = createRequire(import.meta.url)('semver') as SemverApi;
export const VERSION_PROBE_TIMEOUT_MS = 20_000;
const VERSION_PROBE_MAX_BUFFER = 64 * 1024;

const INCONCLUSIVE_PROBE_CODES = new Set([
  'EBUSY',
  'EACCES',
  'EPERM',
  'ETXTBSY',
  'EMFILE',
  'ENOSPC',
]);

export class BinaryVersionProbeInconclusiveError extends Error {
  readonly code = 'probe_inconclusive' as const;
}

export function isBinaryVersionProbeInconclusiveError(err: unknown): boolean {
  return (
    err instanceof BinaryVersionProbeInconclusiveError ||
    (err instanceof Error && INCONCLUSIVE_PROBE_CODES.has(String((err as { code?: unknown }).code)))
  );
}

export function normalizeBinaryVersion(version: string): string | null {
  return semver.valid(version.trim());
}

export function isBinaryVersionNotOlder(candidate: string, required: string): boolean {
  return semver.gte(candidate, required);
}

const NAMED_VERSION_PREFIXES = new Set(['pi', 'codex-cli']);

function normalizeVersionToken(token: string | undefined): string | null {
  return token ? normalizeBinaryVersion(token.replace(/^v(?=\d)/, '')) : null;
}

export function parseBinaryVersionOutput(stdout: string, stderr: string): string | null {
  const output = (stdout || stderr).trim();
  const firstLine = output.split(/\r?\n/, 1)[0]?.trim() ?? '';
  const tokens = firstLine.split(/\s+/);
  const leadingVersion = normalizeVersionToken(tokens[0]);
  if (leadingVersion) return leadingVersion;
  if (tokens.length === 2 && NAMED_VERSION_PREFIXES.has(tokens[0]?.toLowerCase() ?? '')) {
    return normalizeVersionToken(tokens[1]);
  }
  return null;
}

export async function probeBinaryVersion(
  binaryPath: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    return parseBinaryVersionOutput(await readBinaryVersionOutput(binaryPath, signal), '');
  } catch {
    return null;
  }
}

export async function probeBinaryVersionOrInconclusive(
  binaryPath: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    return parseBinaryVersionOutput(await readBinaryVersionOutput(binaryPath, signal), '');
  } catch (err) {
    if (isBinaryVersionProbeInconclusiveError(err)) {
      if (err instanceof BinaryVersionProbeInconclusiveError) throw err;
      const code = (err as { code?: unknown }).code;
      throw new BinaryVersionProbeInconclusiveError(
        `${binaryPath} --version could not be checked${code === undefined ? '' : ` (${String(code)})`}`,
        { cause: err },
      );
    }
    return null;
  }
}

export async function readBinaryVersionOutput(
  binaryPath: string,
  signal?: AbortSignal,
  timeoutMs = VERSION_PROBE_TIMEOUT_MS,
): Promise<string> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cindy-version-probe-'));
  try {
    return await new Promise<string>((resolve, reject) => {
      execFile(
        binaryPath,
        ['--version'],
        {
          encoding: 'utf8',
          maxBuffer: VERSION_PROBE_MAX_BUFFER,
          timeout: timeoutMs,
          windowsHide: true,
          signal,
          env: { ...process.env, CODEX_HOME: home },
        },
        (error, stdout, stderr) => {
          if (error) {
            if (error.killed && !signal?.aborted) {
              reject(
                new BinaryVersionProbeInconclusiveError(
                  `${binaryPath} --version timed out after ${timeoutMs}ms (${error.signal ?? 'killed'})`,
                  { cause: error },
                ),
              );
              return;
            }
            reject(error);
            return;
          }
          const firstLine = (stdout || stderr).trim().split(/\r?\n/, 1)[0]?.trim();
          if (!firstLine) reject(new Error('empty --version output'));
          else resolve(firstLine);
        },
      );
    });
  } finally {
    await rm(home, { recursive: true, force: true }).catch(() => undefined);
  }
}
