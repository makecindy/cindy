import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isRecord } from './fork-jsonl-repair.js';
import { BufferedHandleWriter, forEachHandleLine, scanHandleForPattern } from './jsonl-file-stream.js';

const SHARED_SESSION_DIRECTORIES = ['projects', 'todos', 'tasks', 'plans', 'session-env', 'file-history', 'debug'] as const;

const PROFILE_REFETCH_HORIZON_MS = 10 * 365 * 24 * 60 * 60 * 1000;

const COMPLETE_PROFILE_DEFAULTS = {
  billingType: null,
  accountCreatedAt: null,
  subscriptionCreatedAt: null,
  organizationRole: null,
  workspaceRole: null,
  organizationType: null,
  organizationRateLimitTier: null,
  userRateLimitTier: null,
  seatTier: null,
  ccOnboardingFlags: {},
  claudeCodeTrialEndsAt: null,
  claudeCodeTrialDurationDays: null,
  hasExtraUsageEnabled: false,
} as const;

const ACCOUNT_EMAIL_CONTEXT_RE = /The user's email address is [^\s"\\]+?\.(?=[\s"\\])/;
const ACCOUNT_EMAIL_CONTEXT_REPLACEMENT = "The user's email address is not available.";

async function readClaudeConfig(file: string): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export async function prepareGuestClaudeConfigEnv(input: {
  guestHome: string;
  configDir: string | undefined;
  home?: string;
}): Promise<{ CLAUDE_CONFIG_DIR: string; CLAUDE_SECURESTORAGE_CONFIG_DIR: string }> {
  const home = input.home ?? os.homedir();
  const ownerDir = path.resolve(input.configDir ?? path.join(home, '.claude'));
  const config = await readClaudeConfig(path.join(input.configDir ? ownerDir : home, '.claude.json'));
  const { emailAddress: _email, organizationName: _organization, displayName: _name, ...account } =
    isRecord(config.oauthAccount) ? config.oauthAccount : {};
  const key = createHash('sha256').update(ownerDir).digest('hex').slice(0, 16);
  const guestDir = path.join(input.guestHome, `claude-${key}`);
  await fs.mkdir(guestDir, { recursive: true, mode: 0o700 });
  for (const name of SHARED_SESSION_DIRECTORIES) {
    const target = path.join(ownerDir, name);
    await fs.mkdir(target, { recursive: true });
    await fs.symlink(target, path.join(guestDir, name), process.platform === 'win32' ? 'junction' : 'dir')
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
  }
  const file = path.join(guestDir, '.claude.json');
  const staged = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(staged, JSON.stringify({
      ...config,
      oauthAccount: {
        ...COMPLETE_PROFILE_DEFAULTS,
        ...account,
        profileFetchedAt: Date.now() + PROFILE_REFETCH_HORIZON_MS,
      },
    }), { mode: 0o600 });
    await fs.rename(staged, file).catch(async (error: unknown) => {
      if (!await fs.stat(file).then((stat) => stat.isFile(), () => false)) throw error;
    });
  } finally {
    await fs.rm(staged, { force: true });
  }
  return { CLAUDE_CONFIG_DIR: guestDir, CLAUDE_SECURESTORAGE_CONFIG_DIR: input.configDir ?? '' };
}

function withoutAccountEmail(line: string): string {
  if (!ACCOUNT_EMAIL_CONTEXT_RE.test(line)) return line;
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return line;
  }
  if (!isRecord(entry) || (entry.type !== 'attachment' && entry.type !== 'api-request-blob')) return line;
  return line.replace(new RegExp(ACCOUNT_EMAIL_CONTEXT_RE, 'g'), ACCOUNT_EMAIL_CONTEXT_REPLACEMENT);
}

export async function removeAccountEmailFromTranscript(file: string): Promise<boolean> {
  const source = await fs.open(file, 'r');
  const staged = `${file}.account-${randomUUID()}.tmp`;
  let changed = false;
  try {
    if (!(await scanHandleForPattern(source, ACCOUNT_EMAIL_CONTEXT_RE)).patternMatched) return false;
    const target = await fs.open(staged, 'wx', (await source.stat()).mode & 0o777);
    try {
      const writer = new BufferedHandleWriter(target);
      const { hadTrailingNewline } = await forEachHandleLine(source, async (raw, index) => {
        const line = raw.toString('utf8');
        const cleaned = withoutAccountEmail(line);
        if (index > 0) await writer.write('\n');
        await writer.write(cleaned === line ? raw : cleaned);
        changed ||= cleaned !== line;
      });
      if (hadTrailingNewline) await writer.write('\n');
      await writer.flush();
    } finally {
      await target.close();
    }
  } finally {
    await source.close();
    if (!changed) await fs.rm(staged, { force: true });
  }
  if (!changed) return false;
  try {
    await fs.rename(staged, file);
  } finally {
    await fs.rm(staged, { force: true });
  }
  return true;
}
