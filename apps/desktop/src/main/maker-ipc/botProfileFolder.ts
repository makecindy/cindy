import { constants, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, promises as fs, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  assertWorkspaceMoveReady,
  provisionDecoupledWorkspace,
} from '../workspace-migration/service.js';
import { readBuddyWorkspaceRootForOwner } from '../buddy-workspace-settings.js';
import { readImportSkillInterpreterAliases } from '../bot-import/skillFileStreams.js';
import { stageExclusiveFileSync } from '../utils/atomicWriteFile.js';
import { readBoundedFileNoFollowWithStat } from '../utils/readBoundedFile.js';
import { BOT_SKILL_SLOTS, botSkillSlot, isBotSkillTouched, logBotSkillMigrationConflict } from './botSkillMigrationState.js';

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
  if (await claimLegacyOwner(source, ownerRoot) !== 'current') return false;
  await fs.mkdir(path.dirname(target), { recursive: true });
  const staging = `${target}.migrating-${process.pid}-${(writeSeq += 1)}`;
  await fs.rm(staging, { recursive: true, force: true });
  try {
    await copyRegularTree(source, staging, isLegacySkillSlot);
    let changed: boolean;
    try {
      await fs.rename(staging, target);
      changed = true;
    } catch {
      await fs.mkdir(target, { recursive: true });
      changed = (await mergeMissingTree(staging, target)) > 0;
    }
    const skillsChanged = await migrateHostBotSkillHome(ownerRoot, legacyUserDataDir, botId, undefined, () => {}, undefined, true);
    if (await fs.lstat(path.join(target, BOT_SKILL_HOME_RECEIPT)).catch(missingLegacyPath)) {
      await writeBotHomeMigrationReceipt(receipt);
    }
    return changed || skillsChanged;
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

async function copyRegularTree(source: string, target: string, skip?: (relative: string) => boolean,
  copyLink?: (from: string, to: string) => Promise<boolean>): Promise<boolean> {
  const sourceStat = await fs.lstat(source);
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
    throw new BotProfileFolderError('INVALID_ARGS', 'legacy Bot Home must be a real directory');
  }
  await fs.mkdir(target, { recursive: true });
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    if (skip?.(entry.name) || (!entry.isSymbolicLink() && isLegacyOwnerClaimFile(entry.name))) continue;
    const sourcePath = path.join(source, entry.name);
    const targetPath = path.join(target, entry.name);
    if (entry.isSymbolicLink()) {
      if (copyLink && !await copyLink(sourcePath, targetPath)) return false;
    } else if (entry.isDirectory()) {
      if (!await copyRegularTree(sourcePath, targetPath, skip && (relative => skip(`${entry.name}/${relative}`)), copyLink)) return false;
    } else if (entry.isFile()) {
      await fs.copyFile(sourcePath, targetPath);
    }
  }
  return true;
}

async function stageLegacySkill(source: string, stage: string): Promise<boolean> {
  let aliases: Map<string, string> | undefined;
  const stagedAliases = new Map<string, string>();
  const complete = await copyRegularTree(source, stage, undefined, async (from, to) => {
    aliases ??= await readImportSkillInterpreterAliases(source).catch(() => new Map<string, string>());
    const verified = aliases.get(from);
    if (!verified) return false;
    await fs.symlink(await fs.readlink(from), to, 'file');
    stagedAliases.set(to, verified);
    return true;
  });
  if (!complete) return false;
  for (const [alias, verified] of stagedAliases) {
    if (await fs.realpath(alias).catch(() => undefined) !== verified) return false;
  }
  return true;
}

function legacyOwnerClaimValue(ownerRoot: string): string {
  return createHash('sha256').update(path.resolve(ownerRoot), 'utf8').digest('hex');
}

type LegacyOwnerClaimStatus = 'current' | 'foreign' | 'unconfirmed' | 'unusable' | 'unverified';
const LEGACY_OWNER_CLAIM_MAX_BYTES = 1024;
const LEGACY_OWNER_CLAIM_SETTLE_MS = 2000;
const LEGACY_OWNER_CLAIM_STAGE_SUFFIX = '.owner-claim.tmp';
const isLegacyOwnerClaimFile = (name: string) => name === LEGACY_OWNER_CLAIM
  || /^\.cindy-[a-f0-9-]{36}\.owner-claim\.tmp$/.test(name);
const isPendingLegacyClaim = (status: LegacyOwnerClaimStatus) => status === 'unverified' || status === 'unconfirmed';

async function legacyOwnerClaimStatus(source: string, ownerRoot: string): Promise<LegacyOwnerClaimStatus> {
  const claimPath = path.join(source, LEGACY_OWNER_CLAIM);
  let file: Awaited<ReturnType<typeof readBoundedFileNoFollowWithStat>>;
  try {
    const claim = await fs.lstat(claimPath).catch(missingLegacyPath);
    if (!claim) return 'unconfirmed';
    if (!claim.isFile() || claim.size > LEGACY_OWNER_CLAIM_MAX_BYTES) return 'unusable';
    file = await readBoundedFileNoFollowWithStat(claimPath, LEGACY_OWNER_CLAIM_MAX_BYTES,
      { containWithin: await fs.realpath(source), nonBlocking: true });
  } catch {
    return 'unverified';
  }
  if (!file) return 'unverified';
  let hash: unknown;
  try {
    hash = JSON.parse(file.bytes.toString('utf8'))?.ownerRootSha256;
  } catch {}
  if (typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)) {
    return hash === legacyOwnerClaimValue(ownerRoot) ? 'current' : 'foreign';
  }
  const age = Date.now() - Number(file.stat.mtimeNs / 1_000_000n);
  return age < LEGACY_OWNER_CLAIM_SETTLE_MS && age > -LEGACY_OWNER_CLAIM_SETTLE_MS ? 'unverified' : 'unusable';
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

async function claimLegacyOwner(source: string, ownerRoot: string, assertWritable?: () => void): Promise<LegacyOwnerClaimStatus> {
  if (!isRealLegacyDirectory(source)) return 'unverified';
  const status = await legacyOwnerClaimStatus(source, ownerRoot);
  if (status !== 'unconfirmed') return status;
  const claimPath = path.join(source, LEGACY_OWNER_CLAIM);
  const ownerRootSha256 = legacyOwnerClaimValue(ownerRoot);
  assertWritable?.();
  const stage = stageExclusiveFileSync(claimPath, JSON.stringify({ schemaVersion: 1, ownerRootSha256 }) + '\n', 0o600, LEGACY_OWNER_CLAIM_STAGE_SUFFIX);
  try {
    assertWritable?.();
    try { linkSync(stage, claimPath); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || (!HARD_LINK_UNSUPPORTED_CODES.has(code) && code !== 'EXDEV')) throw error;
      copyFileSync(stage, claimPath, constants.COPYFILE_EXCL);
    }
    return 'current';
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
    return legacyOwnerClaimStatus(source, ownerRoot);
  } finally {
    rmSync(stage, { force: true });
  }
}

function missingLegacyPath(error: NodeJS.ErrnoException): undefined {
  if (error.code === 'ENOENT') return undefined;
  throw error;
}

const BOT_SKILL_SCOPED_RECEIPT = '.cindy-bot-skill-scoped-v1.json';
const BOT_SKILL_GLOBAL_RECEIPT = '.cindy-bot-skill-global-v1.json';
const BOT_SKILL_HOME_RECEIPT = '.cindy-bot-skill-home-v1.json';

function writeSourceReceipt(receipt: string, assertWritable: () => void) {
  assertWritable();
  mkdirSync(path.dirname(receipt), { recursive: true });
  try { writeFileSync(receipt, '{"schemaVersion":1}\n', { flag: 'wx' }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
}

function legacySkillSources(ownerRoot: string, profileRoot: string, botId: string, homeOnly = false) {
  const home = botProfileDir(ownerRoot, botId);
  const foreignRoot = path.resolve(profileRoot) !== path.resolve(ownerRoot);
  const legacyHome = foreignRoot ? [{ directory: botProfileDir(profileRoot, botId),
    receipt: path.join(home, BOT_SKILL_HOME_RECEIPT), requiresClaim: true, homeSource: true }] : [];
  if (homeOnly) return legacyHome;
  const scoped = path.join(ownerRoot, 'bot-skills', botDirName(botId));
  const global = path.join(profileRoot, 'bot-skills', botDirName(botId));
  const sources = [{ directory: scoped, receipt: path.join(home, BOT_SKILL_SCOPED_RECEIPT), requiresClaim: false, homeSource: false }];
  if (path.resolve(global) !== path.resolve(scoped)) {
    sources.push({ directory: global, receipt: path.join(home, BOT_SKILL_GLOBAL_RECEIPT), requiresClaim: true, homeSource: false });
  }
  return [...legacyHome, ...sources];
}

function isRealLegacyDirectory(directory: string): boolean {
  try { return lstatSync(directory).isDirectory(); }
  catch (error) { return missingLegacyPath(error as NodeJS.ErrnoException) ?? false; }
}

const PROJECT_SKILLS_SLOT = 'workspace/.agents/skills';
const isLegacySkillSlot = (relative: string) => BOT_SKILL_SLOTS.some(slot => slot === relative);

function isRealSkillSlot(home: string, slot: string): boolean {
  if (!isRealLegacyDirectory(home)) return false;
  let dir = home;
  return slot.split('/').every(part => {
    dir = path.join(dir, part);
    return isRealLegacyDirectory(dir);
  });
}

async function mergeLegacySkillSlots(
  source: string, home: string, assertWritable: () => void, projectMode?: boolean, workspace?: string,
): Promise<{ changed: boolean; deferred: boolean }> {
  if (!isRealLegacyDirectory(home)) return { changed: false, deferred: false };
  let changed = false;
  let deferred = false;
  for (const slot of BOT_SKILL_SLOTS) {
    if (!isRealSkillSlot(source, slot)) continue;
    const incoming = path.join(source, slot);
    const targetSlot = slot === 'disabled-skills' || projectMode === undefined
      ? slot : projectMode ? PROJECT_SKILLS_SLOT : 'skills';
    for (const entry of await fs.readdir(incoming, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const occupied = () => {
        if (isBotSkillTouched(home, entry.name, workspace)) {
          logBotSkillMigrationConflict(incoming, entry.name);
          return true;
        }
        return BOT_SKILL_SLOTS.some(location => {
          const [root, relative] = botSkillSlot(home, location, workspace);
          return isRealSkillSlot(root, relative)
            && lstatSync(path.join(root, relative, entry.name), { throwIfNoEntry: false });
        });
      };
      if (occupied()) continue;
      assertWritable();
      const [targetRoot, targetRelative] = botSkillSlot(home, targetSlot, workspace);
      if (!isRealLegacyDirectory(targetRoot)) {
        if (projectMode && targetSlot === PROJECT_SKILLS_SLOT) deferred = true;
        continue;
      }
      let cursor = targetRoot;
      for (const segment of targetRelative.split('/')) {
        cursor = path.join(cursor, segment);
        mkdirSync(cursor, { recursive: true });
        if (!isRealLegacyDirectory(cursor)) throw new BotProfileFolderError('INVALID_ARGS', 'Invalid skill destination');
      }
      const stage = mkdtempSync(path.join(cursor, '.skill-migration-'));
      try {
        if (!isRealSkillSlot(source, slot)) continue;
        const sourceDir = path.join(incoming, entry.name);
        if (!isRealLegacyDirectory(sourceDir)) continue;
        if (!await stageLegacySkill(sourceDir, stage)) {
          deferred = true;
          continue;
        }
        assertWritable();
        if (occupied()) continue;
        if (!isRealSkillSlot(targetRoot, targetRelative) || !isRealLegacyDirectory(stage)) {
          deferred = true;
          continue;
        }
        renameSync(stage, path.join(cursor, entry.name));
        changed = true;
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
    }
  }
  return { changed, deferred };
}

export async function readLegacyBotSkillHomes(ownerRoot: string, profileRoot: string, botId: string) {
  const homes: string[] = [];
  let pendingOwnerClaim = false;
  for (const { directory, receipt, requiresClaim, homeSource } of legacySkillSources(ownerRoot, profileRoot, botId)) {
    if (await fs.lstat(receipt).catch(missingLegacyPath)) continue;
    if (homeSource && await fs.lstat(path.join(botProfileDir(ownerRoot, botId), '.cindy-home-migration-v1.json')).catch(missingLegacyPath)) continue;
    if (!isRealLegacyDirectory(path.dirname(directory)) || !isRealLegacyDirectory(directory)) continue;
    const claim = requiresClaim ? await legacyOwnerClaimStatus(directory, ownerRoot) : 'current';
    if (claim === 'current') homes.push(directory);
    pendingOwnerClaim ||= isPendingLegacyClaim(claim);
  }
  return { homes, pendingOwnerClaim };
}

export async function migrateHostBotSkillHome(
  ownerRoot: string, profileRoot: string, botId: string, projectMode: boolean | undefined, assertWritable: () => void, workspace?: string,
  homeOnly = false,
): Promise<boolean> {
  const home = botProfileDir(ownerRoot, botId);
  let changed = false;
  for (const { directory: source, receipt, requiresClaim, homeSource } of legacySkillSources(ownerRoot, profileRoot, botId, homeOnly)) {
    if (await fs.lstat(receipt).catch(missingLegacyPath)) continue;
    if (homeSource && await fs.lstat(path.join(home, '.cindy-home-migration-v1.json')).catch(missingLegacyPath)) continue;
    if (!isRealLegacyDirectory(path.dirname(source)) || !isRealLegacyDirectory(source)) continue;
    const claim = requiresClaim ? await claimLegacyOwner(source, ownerRoot, assertWritable) : 'current';
    if (claim === 'current') {
      assertWritable();
      mkdirSync(home, { recursive: true });
      const { changed: imported, deferred } = await mergeLegacySkillSlots(source, home, assertWritable, projectMode, workspace);
      changed ||= imported;
      if (!homeSource && !await importLegacySkillPlugin(source, home, assertWritable)) continue;
      if (deferred) continue;
    }
    if (claim === 'current' || claim === 'foreign') writeSourceReceipt(receipt, assertWritable);
  }
  return changed;
}

async function importLegacySkillPlugin(source: string, home: string, assertWritable: () => void): Promise<boolean> {
  const incoming = path.join(source, '.claude-plugin');
  const target = path.join(home, '.claude-plugin');
  if (!isRealLegacyDirectory(incoming)) return true;
  async function matchesTree(from: string, to: string): Promise<boolean> {
    if (!isRealLegacyDirectory(to)) return false;
    for (const entry of await fs.readdir(from, { withFileTypes: true })) {
      const previous = path.join(from, entry.name);
      const current = path.join(to, entry.name);
      if (entry.isDirectory() && !await matchesTree(previous, current)) return false;
      if (entry.isFile()) {
        if (!(await fs.lstat(current).catch(missingLegacyPath))?.isFile()) return false;
        if (!(await fs.readFile(previous)).equals(await fs.readFile(current))) return false;
      }
    }
    return true;
  }
  if (lstatSync(target, { throwIfNoEntry: false })) return matchesTree(incoming, target);
  const stage = mkdtempSync(path.join(home, '.skill-plugin-'));
  try {
    await copyRegularTree(incoming, stage);
    assertWritable();
    if (lstatSync(target, { throwIfNoEntry: false })) return await matchesTree(stage, target);
    renameSync(stage, target);
    return true;
  } finally { rmSync(stage, { recursive: true, force: true }); }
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
  const home = botProfileDir(userDataDir, botId);
  const profileRoot = path.resolve(legacyUserDataDir ?? userDataDir);
  const legacyRoot = path.join(profileRoot, 'bot-skills', botDirName(botId));
  const skillsTarget = resolveInside(userDataDir, botId, 'skills');
  if (profileRoot === path.resolve(userDataDir) && isRealSkillSlot(legacyRoot, 'skills')
    && !(await fs.lstat(path.join(home, BOT_SKILL_SCOPED_RECEIPT)).catch(missingLegacyPath))
    && !BOT_SKILL_SLOTS.some(slot => lstatSync(path.join(home, slot), { throwIfNoEntry: false }))
    && !BOT_SKILL_SLOTS.some(slot => slot !== 'skills' && isRealSkillSlot(legacyRoot, slot))) {
    await fs.mkdir(home, { recursive: true });
    await fs.rename(path.join(legacyRoot, 'skills'), skillsTarget);
    await fs.rename(path.join(legacyRoot, '.claude-plugin'), resolveInside(userDataDir, botId, '.claude-plugin')).catch(() => {});
    await fs.rm(legacyRoot, { recursive: true, force: true }).catch(() => {});
    return true;
  }
  return migrateHostBotSkillHome(userDataDir, profileRoot, botId, undefined, () => {});
}
