import { createHash } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

const MAX_CLAUDE_CONFIG_BYTES = 16 * 1024 * 1024;
const DIGEST_RE = /^[a-f0-9]{64}$/;

export type ClaudeTranscriptOwner =
  | { kind: 'none' }
  | { kind: 'account'; digest: string }
  | { kind: 'unknown' };

export const CLAUDE_OWNER_UNKNOWN = 'unknown';

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export function claudeSessionOwnerDigest(accountUuid: string, organizationUuid: string): string {
  return createHash('sha256')
    .update(JSON.stringify(['claude-session-owner-v1', accountUuid, organizationUuid]))
    .digest('hex');
}

export function isClaudeOwnerManifestValue(value: unknown): value is string {
  return typeof value === 'string' && (value === CLAUDE_OWNER_UNKNOWN || DIGEST_RE.test(value));
}

export function claudeOwnerToManifestValue(owner: ClaudeTranscriptOwner): string | undefined {
  if (owner.kind === 'account') return owner.digest;
  if (owner.kind === 'unknown') return CLAUDE_OWNER_UNKNOWN;
  return undefined;
}

export function claudeOwnerFromManifestValue(value: string | undefined): ClaudeTranscriptOwner {
  if (value === undefined) return { kind: 'none' };
  if (DIGEST_RE.test(value)) return { kind: 'account', digest: value };
  return { kind: 'unknown' };
}

export async function readClaudeTranscriptOwner(filePath: string): Promise<ClaudeTranscriptOwner> {
  const stream = createReadStream(filePath, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let digest: string | undefined;
  try {
    for await (const line of lines) {
      if (!line.includes('"session-owner"')) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const entry = parsed as Record<string, unknown>;
      if (entry.type !== 'session-owner') continue;
      const via = entry.via;
      if (via !== undefined && via !== 'login') return { kind: 'unknown' };
      const accountUuid = nonEmptyString(entry.accountUuid);
      const organizationUuid = nonEmptyString(entry.organizationUuid);
      if (!accountUuid || !organizationUuid) return { kind: 'unknown' };
      const current = claudeSessionOwnerDigest(accountUuid, organizationUuid);
      if (digest !== undefined && digest !== current) return { kind: 'unknown' };
      digest = current;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return digest ? { kind: 'account', digest } : { kind: 'none' };
}

export function claudeAccountConfigFile(
  configDir: string,
  options?: { home?: string; env?: NodeJS.ProcessEnv },
): string {
  const home = options?.home ?? os.homedir();
  const env = options?.env ?? process.env;
  const resolvedDir = path.resolve(configDir);
  const defaultDir = path.resolve(home, '.claude');
  const envDir = env.CLAUDE_CONFIG_DIR && path.isAbsolute(env.CLAUDE_CONFIG_DIR)
    ? path.resolve(env.CLAUDE_CONFIG_DIR)
    : undefined;
  if (resolvedDir === defaultDir && envDir !== defaultDir) {
    return path.join(home, '.claude.json');
  }
  return path.join(resolvedDir, '.claude.json');
}

export async function readClaudeConfigDirOwnerDigest(
  configDir: string,
  options?: { home?: string; env?: NodeJS.ProcessEnv },
): Promise<string | null> {
  const file = claudeAccountConfigFile(configDir, options);
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_CLAUDE_CONFIG_BYTES) return null;
    const raw = await fs.readFile(file, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const account = (parsed as Record<string, unknown>).oauthAccount;
    if (!account || typeof account !== 'object' || Array.isArray(account)) return null;
    const record = account as Record<string, unknown>;
    const accountUuid = nonEmptyString(record.accountUuid);
    const organizationUuid = nonEmptyString(record.organizationUuid);
    if (!accountUuid || !organizationUuid) return null;
    return claudeSessionOwnerDigest(accountUuid, organizationUuid);
  } catch {
    return null;
  }
}
