import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  assertWorkspaceMoveReady,
  provisionDecoupledWorkspace,
} from '../workspace-migration/service.js';
import { readBuddyWorkspaceRootForOwner } from '../buddy-workspace-settings.js';

import { teammateFolderName } from '@cindy/maker-shared/teammate-project';

let writeSeq = 0;
const HARD_LINK_UNSUPPORTED_CODES = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EISDIR']);
const LEGACY_OWNER_CLAIM = '.cindy-owner-claim-v1.json';

export const BOT_PROFILE_TEXT_MAX_BYTES = 64 * 1024;

export type BotProfileFolderErrorCode = 'INVALID_ARGS' | 'TEXT_TOO_LARGE';

export class BotProfileFolderError extends Error {
  constructor(
    readonly errorCode: BotProfileFolderErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'BotProfileFolderError';
  }
}

function botDirName(botId: string): string {
  const trimmed = botId.trim();
  if (!trimmed) throw new BotProfileFolderError('INVALID_ARGS', 'botId required');
  const safe = teammateFolderName(trimmed);
  if (!safe) {
    throw new BotProfileFolderError('INVALID_ARGS', 'botId is not usable as a directory name');
  }
  return safe;
}

export function botProfileDir(userDataDir: string, botId: string): string {
  return path.join(userDataDir, 'bots', botDirName(botId));
}

export async function ensureBotWorkspaceDir(
  userDataDir: string,
  botId: string,
  legacyUserDataDir?: string,
): Promise<string> {
  await migrateLegacyBotProfileFolder(userDataDir, legacyUserDataDir, botId);
  await assertWorkspaceMoveReady(userDataDir, botId);
  const workspace = path.join(botProfileDir(userDataDir, botId), 'workspace');
  const existing = await fs.lstat(workspace).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!existing) {
    const customRoot = await readBuddyWorkspaceRootForOwner(userDataDir);
    if (customRoot) {
      return provisionDecoupledWorkspace(userDataDir, botId, customRoot);
    }
    await fs.mkdir(workspace, { recursive: true });
  }
  return workspace;
}

export async function ensureBotChatOnlyWorkspaceDir(
  userDataDir: string,
  botId: string,
  routeKey: string,
): Promise<string> {
  const workspace = path.join(userDataDir, 'chat-workspaces', createHash('sha256').update(routeKey + ':' + botId).digest('hex'));
  await fs.mkdir(workspace, { recursive: true });
  return workspace;
}

export function botProfileMemoryDir(userDataDir: string, botId: string): string {
  return path.join(botProfileDir(userDataDir, botId), 'memories');
}

export async function ensureBotContentDirs(
  userDataDir: string,
  botId: string,
  legacyUserDataDir?: string,
): Promise<string[]> {
  await migrateLegacyBotProfileFolder(userDataDir, legacyUserDataDir, botId);
  const home = botProfileDir(userDataDir, botId);
  const workspace = path.join(home, 'workspace');
  const dirs = [path.join(home, 'memories'), path.join(home, 'skills')];
  await Promise.all(dirs.map((dir) => fs.mkdir(dir, { recursive: true })));
  return [workspace];
}

const SLOT = {
  soul: 'SOUL.md',
  userContext: path.join('memories', 'USER.md'),
  systemPrompt: 'system_prompt.md',
  config: 'config.json',
} as const;

function resolveInside(userDataDir: string, botId: string, relative: string): string {
  const root = path.resolve(botProfileDir(userDataDir, botId));
  const resolved = path.resolve(root, relative);
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new BotProfileFolderError('INVALID_ARGS', `unsafe path: ${relative}`);
  }
  return resolved;
}

async function readTextSlot(absPath: string, strict = false): Promise<string> {
  try {
    return await fs.readFile(absPath, 'utf8');
  } catch (error) {
    if (strict && (error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    return '';
  }
}

async function writeTextAtomic(absPath: string, content: string): Promise<void> {
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > BOT_PROFILE_TEXT_MAX_BYTES) {
    throw new BotProfileFolderError(
      'TEXT_TOO_LARGE',
      `content exceeds ${BOT_PROFILE_TEXT_MAX_BYTES} bytes`,
    );
  }
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  const tmp = `${absPath}.tmp-${process.pid}-${(writeSeq += 1)}`;
  await fs.writeFile(tmp, content, 'utf8');
  try {
    await fs.rename(tmp, absPath);
  } catch (cause) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw cause;
  }
}

async function writeTextIfAbsent(absPath: string, content: string): Promise<boolean> {
  if (Buffer.byteLength(content, 'utf8') > BOT_PROFILE_TEXT_MAX_BYTES) {
    throw new BotProfileFolderError(
      'TEXT_TOO_LARGE',
      `content exceeds ${BOT_PROFILE_TEXT_MAX_BYTES} bytes`,
    );
  }
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  const tmp = `${absPath}.tmp-${process.pid}-${(writeSeq += 1)}`;
  try {
    await fs.writeFile(tmp, content, 'utf8');
    try {
      await fs.link(tmp, absPath);
      return true;
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return false;
      if (!code || !HARD_LINK_UNSUPPORTED_CODES.has(code)) throw cause;
    }
    try {
      await fs.access(absPath);
      return false;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
    }
    await fs.rename(tmp, absPath);
    return true;
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

export interface BotProfileFolderContent {
  identitySource: string;
  userContextSource: string;
  systemPromptOverride: string;
  config: Record<string, unknown>;
}

function parseJsonOr<T>(raw: string, fallback: T, accept: (value: unknown) => boolean): T {
  if (!raw.trim()) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    return accept(parsed) ? (parsed as T) : fallback;
  } catch {
    return fallback;
  }
}

const VOLATILE_CONFIG_KEYS: readonly string[] = [
  'harness', 'providerId', 'model', 'effort', 'fastMode', 'agentDeviceId',
  'modelOverride', 'modelChain', 'modelChainOverride',
];

function isConfigRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function withoutVolatileConfig(config: Record<string, unknown>): Record<string, unknown> {
  if (!VOLATILE_CONFIG_KEYS.some(key => key in config)) return config;
  return Object.fromEntries(Object.entries(config).filter(([key]) => !VOLATILE_CONFIG_KEYS.includes(key)));
}

async function pruneVolatileConfig(absPath: string): Promise<void> {
  let raw: string;
  try {
    raw = await fs.readFile(absPath, 'utf8');
  } catch {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (!isConfigRecord(parsed)) return;
  const pruned = withoutVolatileConfig(parsed);
  if (pruned === parsed) return;
  const current = await fs.readFile(absPath, 'utf8').catch(() => null);
  if (current !== raw) return;
  await writeTextAtomic(absPath, `${JSON.stringify(pruned, null, 2)}\n`);
}

export async function readBotProfileFolder(
  userDataDir: string,
  botId: string,
  options: { strict?: boolean } = {},
): Promise<BotProfileFolderContent> {
  const at = (relative: string) => resolveInside(userDataDir, botId, relative);
  const strict = options.strict === true;
  const [identitySource, userContextSource, systemPromptOverride, configRaw] = await Promise.all([
    readTextSlot(at(SLOT.soul), strict),
    readTextSlot(at(SLOT.userContext), strict),
    readTextSlot(at(SLOT.systemPrompt), strict),
    readTextSlot(at(SLOT.config), strict),
  ]);
  return {
    identitySource,
    userContextSource,
    systemPromptOverride,
    config: withoutVolatileConfig(parseJsonOr<Record<string, unknown>>(
      configRaw,
      {},
      (value) => !!value && typeof value === 'object' && !Array.isArray(value),
    )),
  };
}

export interface BotProfileFolderPatch {
  identitySource?: string;
  userContextSource?: string;
  systemPromptOverride?: string;
  config?: Record<string, unknown>;
}

export async function writeBotProfileFolder(
  userDataDir: string,
  botId: string,
  patch: BotProfileFolderPatch,
): Promise<void> {
  const at = (relative: string) => resolveInside(userDataDir, botId, relative);
  const writes: Array<Promise<void>> = [];
  if (patch.identitySource !== undefined) {
    writes.push(writeTextAtomic(at(SLOT.soul), patch.identitySource));
  }
  if (patch.userContextSource !== undefined) {
    writes.push(writeTextAtomic(at(SLOT.userContext), patch.userContextSource));
  }
  if (patch.systemPromptOverride !== undefined) {
    writes.push(writeTextAtomic(at(SLOT.systemPrompt), patch.systemPromptOverride));
  }
  if (patch.config !== undefined) {
    writes.push(writeTextAtomic(at(SLOT.config), `${JSON.stringify(withoutVolatileConfig(patch.config), null, 2)}\n`));
  }
  await Promise.all(writes);
}

export async function removeBotProfileFolder(
  userDataDir: string,
  botId: string,
  legacyUserDataDir?: string,
): Promise<void> {
  await fs.rm(botProfileDir(userDataDir, botId), { recursive: true, force: true });
  if (!legacyUserDataDir || path.resolve(userDataDir) === path.resolve(legacyUserDataDir)) return;
  for (const legacyDir of [
    botProfileDir(legacyUserDataDir, botId),
    path.join(legacyUserDataDir, 'bot-skills', botDirName(botId)),
  ]) {
    if (await legacyOwnerClaimMatches(legacyDir, userDataDir)) {
      await fs.rm(legacyDir, { recursive: true, force: true });
    }
  }
}

export interface BotProfileFolderSeed {
  identitySource: string;
  userContextSource: string;
  config: Record<string, unknown>;
}

export interface BotProfileFolderMigration {
  seeded: boolean;
  skillsMoved: boolean;
}

export async function migrateBotProfileFolder(
  userDataDir: string,
  botId: string,
  seed: BotProfileFolderSeed,
  legacyUserDataDir?: string,
): Promise<BotProfileFolderMigration> {
  await migrateLegacyBotProfileFolder(userDataDir, legacyUserDataDir, botId);
  const soulPath = resolveInside(userDataDir, botId, SLOT.soul);
  const at = (relative: string) => resolveInside(userDataDir, botId, relative);
  let seeded = false;
  let seedFailure: unknown = null;
  try {
    await fs.access(soulPath);
  } catch {
    try {
      await writeTextIfAbsent(at(SLOT.userContext), seed.userContextSource);
      await writeTextIfAbsent(at(SLOT.config), `${JSON.stringify(withoutVolatileConfig(seed.config), null, 2)}\n`);
      seeded = await writeTextIfAbsent(soulPath, seed.identitySource);
    } catch (cause) {
      seedFailure = cause;
    }
  }
  try {
    await pruneVolatileConfig(at(SLOT.config));
  } catch (cause) {
    seedFailure ??= cause;
  }

  const skillsMoved = await migrateBotSkillsIntoProfileFolder(userDataDir, botId, legacyUserDataDir);
  if (seedFailure !== null) throw seedFailure;
  return { seeded, skillsMoved };
}

export async function migrateLegacyBotProfileFolder(
  ownerRoot: string,
  legacyUserDataDir: string | undefined,
  botId: string,
): Promise<boolean> {
  if (!legacyUserDataDir || path.resolve(ownerRoot) === path.resolve(legacyUserDataDir)) return false;
  const source = botProfileDir(legacyUserDataDir, botId);
  const target = botProfileDir(ownerRoot, botId);
  const receipt = path.join(target, '.cindy-home-migration-v1.json');
  try {
    await fs.access(receipt);
    return false;
  } catch {
  }
  try {
    await fs.access(source);
  } catch {
    return false;
  }
  if (!(await claimLegacyOwner(source, ownerRoot))) return false;
  await fs.mkdir(path.dirname(target), { recursive: true });
  const staging = `${target}.migrating-${process.pid}-${(writeSeq += 1)}`;
  await fs.rm(staging, { recursive: true, force: true });
  try {
    await copyRegularTree(source, staging);
    try {
      await fs.rename(staging, target);
      await writeBotHomeMigrationReceipt(receipt);
      return true;
    } catch {
      await fs.mkdir(target, { recursive: true });
      const changed = (await mergeMissingTree(staging, target)) > 0;
      await writeBotHomeMigrationReceipt(receipt);
      return changed;
    }
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

async function copyRegularTree(source: string, target: string): Promise<void> {
  const sourceStat = await fs.lstat(source);
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
    throw new BotProfileFolderError('INVALID_ARGS', 'legacy Bot Home must be a real directory');
  }
  await fs.mkdir(target, { recursive: true });
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    if (entry.name === LEGACY_OWNER_CLAIM) continue;
    if (entry.isSymbolicLink()) continue;
    const sourcePath = path.join(source, entry.name);
    const targetPath = path.join(target, entry.name);
    if (entry.isDirectory()) {
      await copyRegularTree(sourcePath, targetPath);
    } else if (entry.isFile()) {
      await fs.copyFile(sourcePath, targetPath);
    }
  }
}

function legacyOwnerClaimValue(ownerRoot: string): string {
  return createHash('sha256').update(path.resolve(ownerRoot), 'utf8').digest('hex');
}

async function legacyOwnerClaimMatches(source: string, ownerRoot: string): Promise<boolean> {
  try {
    const parsed = JSON.parse(
      await fs.readFile(path.join(source, LEGACY_OWNER_CLAIM), 'utf8'),
    ) as { ownerRootSha256?: unknown };
    return parsed.ownerRootSha256 === legacyOwnerClaimValue(ownerRoot);
  } catch {
    return false;
  }
}

async function claimLegacyOwner(source: string, ownerRoot: string): Promise<boolean> {
  const claimPath = path.join(source, LEGACY_OWNER_CLAIM);
  const ownerRootSha256 = legacyOwnerClaimValue(ownerRoot);
  try {
    const handle = await fs.open(claimPath, 'wx');
    try {
      await handle.writeFile(
        `${JSON.stringify({ schemaVersion: 1, ownerRootSha256 })}\n`,
        'utf8',
      );
    } finally {
      await handle.close();
    }
    return true;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
    return legacyOwnerClaimMatches(source, ownerRoot);
  }
}

async function writeBotHomeMigrationReceipt(receipt: string): Promise<void> {
  const tmp = `${receipt}.tmp-${process.pid}-${(writeSeq += 1)}`;
  await fs.writeFile(tmp, `${JSON.stringify({ schemaVersion: 1, migratedAt: new Date().toISOString() })}\n`, 'utf8');
  try {
    await fs.rename(tmp, receipt);
  } catch (cause) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw cause;
  }
}

async function mergeMissingTree(staging: string, target: string): Promise<number> {
  let moved = 0;
  const entries = await fs.readdir(staging, { withFileTypes: true });
  for (const entry of entries) {
    const sourcePath = path.join(staging, entry.name);
    const targetPath = path.join(target, entry.name);
    try {
      await fs.rename(sourcePath, targetPath);
      moved += 1;
      continue;
    } catch {
    }
    if (!entry.isDirectory()) continue;
    try {
      if (!(await fs.stat(targetPath)).isDirectory()) continue;
    } catch {
      continue;
    }
    moved += await mergeMissingTree(sourcePath, targetPath);
  }
  return moved;
}

export async function migrateBotSkillsIntoProfileFolder(
  userDataDir: string,
  botId: string,
  legacyUserDataDir?: string,
): Promise<boolean> {
  await migrateLegacyBotProfileFolder(userDataDir, legacyUserDataDir, botId);
  const legacyRoot = path.join(legacyUserDataDir ?? userDataDir, 'bot-skills', botDirName(botId));
  const skillsTarget = resolveInside(userDataDir, botId, 'skills');
  try {
    await fs.access(path.join(legacyRoot, 'skills'));
  } catch {
    return false;
  }
  try {
    await fs.access(skillsTarget);
    return false;
  } catch {
  }
  await fs.mkdir(botProfileDir(userDataDir, botId), { recursive: true });
  const crossOwnerMigration = path.resolve(legacyUserDataDir ?? userDataDir) !== path.resolve(userDataDir);
  if (crossOwnerMigration) {
    if (!(await claimLegacyOwner(legacyRoot, userDataDir))) return false;
    await copyRegularTree(path.join(legacyRoot, 'skills'), skillsTarget);
  } else {
    await fs.rename(path.join(legacyRoot, 'skills'), skillsTarget);
  }
  const pluginSource = path.join(legacyRoot, '.claude-plugin');
  const pluginTarget = resolveInside(userDataDir, botId, '.claude-plugin');
  if (crossOwnerMigration) {
    await copyRegularTree(pluginSource, pluginTarget).catch(() => {});
  } else {
    await fs.rename(pluginSource, pluginTarget).catch(() => {});
    await fs.rm(legacyRoot, { recursive: true, force: true }).catch(() => {});
  }
  return true;
}
