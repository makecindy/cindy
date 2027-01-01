import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseSshEd25519PublicKey } from '@cindy/device-link';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';

export const CLOUD_GUEST_AUTHORIZED_KEYS_FILE = 'cindy-owner-authorized-keys';
export const CLOUD_GUEST_FILE_MARKER = '# Managed by Cindy SSH access; manual edits are overwritten.';
export const CLOUD_GUEST_HELD_SUFFIX = '.held';
const MAX_FILE_BYTES = 1024 * 1024;
const PROFILE_KEY = /^[A-Za-z0-9_-]{1,64}$/;
const BLOCK_BEGIN = /^# >>> Cindy SSH access ([A-Za-z0-9_-]{1,64}) >>>$/;
const BLOCK_END = /^# <<< Cindy SSH access ([A-Za-z0-9_-]{1,64}) <<<$/;

export type AuthorizedKeysKind = 'cloud-guest' | 'user';

export interface AuthorizedKeysTarget {
  kind: AuthorizedKeysKind;
  sshDir: string;
  filePath: string;
}

export class AuthorizedKeysError extends Error {
  constructor(readonly code: 'UNSUPPORTED' | 'CONFLICT', message: string) {
    super(message);
    this.name = 'AuthorizedKeysError';
  }
}

export interface AuthorizedKeyLine {
  publicKey: string;
  comment: string;
}

export interface AuthorizedKeysSnapshot {
  target: AuthorizedKeysTarget;
  profileKey: string;
  replaced: readonly string[];
  content: string | null;
  unmanaged: boolean;
  importable: Array<{ publicKey: string; comment: string | null }>;
  unimportable: number;
  current: string[];
}

export function authorizedKeysTarget(homeDir: string, kind: AuthorizedKeysKind): AuthorizedKeysTarget {
  const sshDir = path.join(homeDir, '.ssh');
  return { kind, sshDir, filePath: path.join(sshDir, kind === 'cloud-guest' ? CLOUD_GUEST_AUTHORIZED_KEYS_FILE : 'authorized_keys') };
}

const begin = (profileKey: string) => `# >>> Cindy SSH access ${profileKey} >>>`;
const end = (profileKey: string) => `# <<< Cindy SSH access ${profileKey} <<<`;

function segments(content: string): string[] {
  return content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

const text = (segment: string) => segment.replace(/\r?\n$/, '');

interface Block { profileKey: string; from: number; to: number }

function blocks(lines: string[]): Block[] {
  const found: Block[] = [];
  let open: { profileKey: string; from: number } | null = null;
  lines.forEach((segment, index) => {
    const line = text(segment);
    const opened = BLOCK_BEGIN.exec(line);
    const closed = BLOCK_END.exec(line);
    if (opened) {
      if (open) throw new AuthorizedKeysError('UNSUPPORTED', 'nested Cindy SSH access block');
      open = { profileKey: opened[1]!, from: index };
    } else if (closed) {
      if (!open || open.profileKey !== closed[1]) throw new AuthorizedKeysError('UNSUPPORTED', 'unmatched Cindy SSH access block end');
      found.push({ ...open, to: index });
      open = null;
    }
  });
  if (open) throw new AuthorizedKeysError('UNSUPPORTED', 'unclosed Cindy SSH access block');
  const keys = found.map((block) => block.profileKey);
  if (new Set(keys).size !== keys.length) throw new AuthorizedKeysError('UNSUPPORTED', 'duplicate Cindy SSH access block');
  return found;
}

async function readExact(filePath: string): Promise<string | null> {
  let stat;
  try {
    stat = await fs.lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!stat.isFile()) throw new AuthorizedKeysError('UNSUPPORTED', 'authorized keys path is not a regular file');
  if (stat.size > MAX_FILE_BYTES) throw new AuthorizedKeysError('UNSUPPORTED', 'authorized keys file is too large');
  const handle = await fs.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const bytes = await handle.readFile();
    if (bytes.length > MAX_FILE_BYTES) throw new AuthorizedKeysError('UNSUPPORTED', 'authorized keys file is too large');
    return bytes.toString('latin1');
  } finally {
    await handle.close();
  }
}

export async function readAuthorizedKeys(
  target: AuthorizedKeysTarget,
  profileKey: string,
  retiredProfileKeys: readonly string[] = [],
): Promise<AuthorizedKeysSnapshot> {
  const replaced = [profileKey, ...retiredProfileKeys];
  if (!replaced.every((key) => PROFILE_KEY.test(key))) throw new Error('invalid SSH access profile key');
  const content = await readExact(target.filePath);
  const lines = content === null ? [] : segments(content);
  const unmanaged = target.kind === 'cloud-guest' && content !== null && content.length > 0
    && text(lines[0] ?? '') !== CLOUD_GUEST_FILE_MARKER;
  const importable: AuthorizedKeysSnapshot['importable'] = [];
  let unimportable = 0;
  if (unmanaged) {
    for (const segment of lines) {
      const line = text(segment).trim();
      if (!line || line.startsWith('#')) continue;
      const key = parseSshEd25519PublicKey(line);
      if (key) importable.push(key);
      else unimportable += 1;
    }
    return { target, profileKey, replaced, content, unmanaged, importable, unimportable, current: [] };
  }
  const current = blocks(lines).filter((block) => replaced.includes(block.profileKey))
    .flatMap((block) => lines.slice(block.from + 1, block.to))
    .map((segment) => parseSshEd25519PublicKey(text(segment))?.publicKey)
    .filter((key): key is string => !!key);
  return { target, profileKey, replaced, content, unmanaged, importable, unimportable, current };
}

function renderBlock(profileKey: string, lines: readonly AuthorizedKeyLine[]): string {
  if (!lines.length) return '';
  return [begin(profileKey), ...lines.map((line) => `${line.publicKey} ${line.comment}`), end(profileKey)].join('\n') + '\n';
}

export function renderAuthorizedKeys(
  snapshot: AuthorizedKeysSnapshot,
  lines: readonly AuthorizedKeyLine[],
  options: { takeOver?: boolean } = {},
): string | null {
  for (const line of lines) {
    if (!parseSshEd25519PublicKey(line.publicKey) || !/^cindy-(?:device|manual):[A-Za-z0-9._:@-]{1,128}$/.test(line.comment))
      throw new Error('invalid derived authorized key line');
  }
  const { profileKey, replaced } = snapshot;
  const block = renderBlock(profileKey, lines);
  let next: string;
  if (snapshot.target.kind === 'cloud-guest') {
    if (snapshot.unmanaged && !options.takeOver) return null;
    const existing = snapshot.unmanaged || snapshot.content === null ? [] : segments(snapshot.content);
    const kept: string[] = [];
    let placed = false;
    for (const item of blocks(existing)) {
      if (replaced.includes(item.profileKey)) {
        if (!placed) kept.push(block);
        placed = true;
        continue;
      }
      const verbatim = existing.slice(item.from, item.to + 1).join('');
      kept.push(verbatim.endsWith('\n') ? verbatim : `${verbatim}\n`);
    }
    if (!placed) kept.push(block);
    next = `${CLOUD_GUEST_FILE_MARKER}\n${kept.join('')}`;
  } else {
    const existing = snapshot.content === null ? [] : segments(snapshot.content);
    const old = blocks(existing).filter((item) => replaced.includes(item.profileKey));
    if (old.length) {
      next = existing.map((segment, index) => {
        if (index === old[0]!.from) return block;
        return old.some((item) => index >= item.from && index <= item.to) ? '' : segment;
      }).join('');
    } else {
      if (!block) return null;
      next = block + (snapshot.content ?? '');
    }
  }
  return next === snapshot.content ? null : next;
}

export async function writeAuthorizedKeys(snapshot: AuthorizedKeysSnapshot, next: string, assertCurrent?: () => void): Promise<void> {
  const { target } = snapshot;
  assertCurrent?.();
  await fs.mkdir(target.sshDir, { recursive: true, mode: 0o700 });
  await withCrossProcessLock(`${target.filePath}.cindy.lock`, { label: 'ssh-authorized-keys', waitMs: 12_000, beforeAttempt: assertCurrent }, async (lock) => {
    if (!lock.held) throw new AuthorizedKeysError('CONFLICT', 'authorized keys file is busy in another process');
    const temp = path.join(target.sshDir, `.${path.basename(target.filePath)}.cindy-${process.pid}-${randomBytes(6).toString('hex')}`);
    try {
      assertCurrent?.();
      await fs.writeFile(temp, Buffer.from(next, 'latin1'), { flag: 'wx', mode: 0o600 });
      assertCurrent?.();
      await fs.chmod(temp, 0o600);
      if (await readExact(target.filePath) !== snapshot.content) {
        throw new AuthorizedKeysError('CONFLICT', 'authorized keys file changed while Cindy was updating it');
      }
      assertCurrent?.();
      await fs.rename(temp, target.filePath);
    } catch (error) {
      await fs.unlink(temp).catch(() => undefined);
      throw error;
    }
  });
}

export async function removeHeldCloudGuestFile(homeDir: string, assertCurrent?: () => void): Promise<boolean> {
  const held = authorizedKeysTarget(homeDir, 'cloud-guest').filePath + CLOUD_GUEST_HELD_SUFFIX;
  let content: string | null;
  try {
    content = await readExact(held);
  } catch (error) {
    if (error instanceof AuthorizedKeysError) return false;
    throw error;
  }
  if (content === null || text(segments(content)[0] ?? '') !== CLOUD_GUEST_FILE_MARKER) return false;
  assertCurrent?.();
  await fs.unlink(held);
  return true;
}
