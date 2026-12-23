import { constants, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, promises as fs, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  assertBotHome,
  assertWorkspaceMoveReady,
  captureWorkspaceResources,
  provisionDecoupledWorkspace,
  recoverProvisionedWorkspace,
} from '../workspace-migration/service.js';
import { directoryDeviceInode, entry } from '../workspace-migration/tree.js';
import { readBuddyWorkspaceRootForOwner } from '../buddy-workspace-settings.js';
import { stageExclusiveFileSync } from '../utils/atomicWriteFile.js';
import { readBoundedFileNoFollowWithStat } from '../utils/readBoundedFile.js';
import { BOT_SKILL_SLOTS, botSkillSlot, isBotSkillTouched, logBotSkillMigrationConflict } from './botSkillMigrationState.js';
import { withBotSkillRuntimeReleased } from './botSkillRuntimeCache.js';
import { withSecurityBoundaryLock } from '../device-link/crossProcessLock.js';
import { BotSkillMigrationAdmissionError, captureBotSkillMigrationAdmission, type BotSkillMigrationAdmission } from './botSkillMigrationAdmission.js';

import { teammateFolderName } from '@cindy/maker-shared/teammate-project';

let writeSeq = 0;
const HARD_LINK_UNSUPPORTED_CODES = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EISDIR']);
const LEGACY_OWNER_CLAIM = '.cindy-owner-claim-v1.json';
const BOT_HOME_RECEIPT = '.cindy-home-migration-v1.json';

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
  assertWritable?: () => void,
): Promise<string> {
  await migrateLegacyBotProfileFolder(userDataDir, legacyUserDataDir, botId, assertWritable);
  return provisionBotWorkspace(userDataDir, botId, assertWritable);
}

async function provisionBotWorkspace(userDataDir: string, botId: string, assertWritable?: () => void): Promise<string> {
  const workspace = path.join(botProfileDir(userDataDir, botId), 'workspace');
  const existing = await fs.lstat(workspace).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!existing) {
    if (await recoverProvisionedWorkspace(userDataDir, botId, assertWritable)) return workspace;
    const customRoot = await readBuddyWorkspaceRootForOwner(userDataDir);
    if (customRoot) {
      return provisionDecoupledWorkspace(userDataDir, botId, customRoot, assertWritable);
    }
    assertWritable?.();
    await fs.mkdir(workspace, { recursive: true });
  } else {
    await assertWorkspaceMoveReady(userDataDir, botId);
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

async function writeTextAtomic(absPath: string, content: string, assertWritable?: () => void): Promise<void> {
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > BOT_PROFILE_TEXT_MAX_BYTES) {
    throw new BotProfileFolderError(
      'TEXT_TOO_LARGE',
      `content exceeds ${BOT_PROFILE_TEXT_MAX_BYTES} bytes`,
    );
  }
  assertWritable?.();
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  const tmp = `${absPath}.tmp-${process.pid}-${(writeSeq += 1)}`;
  assertWritable?.();
  await fs.writeFile(tmp, content, 'utf8');
  try {
    assertWritable?.();
    await fs.rename(tmp, absPath);
  } catch (cause) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw cause;
  }
}

async function writeTextIfAbsent(absPath: string, content: string, assertWritable?: () => void): Promise<boolean> {
  if (Buffer.byteLength(content, 'utf8') > BOT_PROFILE_TEXT_MAX_BYTES) {
    throw new BotProfileFolderError(
      'TEXT_TOO_LARGE',
      `content exceeds ${BOT_PROFILE_TEXT_MAX_BYTES} bytes`,
    );
  }
  assertWritable?.();
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  const tmp = `${absPath}.tmp-${process.pid}-${(writeSeq += 1)}`;
  try {
    assertWritable?.();
    await fs.writeFile(tmp, content, 'utf8');
    try {
      assertWritable?.();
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
    assertWritable?.();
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

async function pruneVolatileConfig(absPath: string, assertWritable?: () => void): Promise<void> {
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
  await writeTextAtomic(absPath, `${JSON.stringify(pruned, null, 2)}\n`, assertWritable);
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
  assertWritable?: () => void,
): Promise<void> {
  const at = (relative: string) => resolveInside(userDataDir, botId, relative);
  const writes: Array<Promise<void>> = [];
  if (patch.identitySource !== undefined) {
    writes.push(writeTextAtomic(at(SLOT.soul), patch.identitySource, assertWritable));
  }
  if (patch.userContextSource !== undefined) {
    writes.push(writeTextAtomic(at(SLOT.userContext), patch.userContextSource, assertWritable));
  }
  if (patch.systemPromptOverride !== undefined) {
    writes.push(writeTextAtomic(at(SLOT.systemPrompt), patch.systemPromptOverride, assertWritable));
  }
  if (patch.config !== undefined) {
    writes.push(writeTextAtomic(at(SLOT.config), `${JSON.stringify(withoutVolatileConfig(patch.config), null, 2)}\n`, assertWritable));
  }
  await Promise.all(writes);
}

export async function removeBotProfileFolder(
  userDataDir: string,
  botId: string,
  legacyUserDataDir?: string,
  assertWritable?: () => void,
): Promise<void> {
  assertWritable?.();
  const profileDir = botProfileDir(userDataDir, botId);
  await withBotSkillRuntimeReleased(profileDir, async () => {
    assertWritable?.();
    await fs.rm(profileDir, { recursive: true, force: true });
  });
  if (!legacyUserDataDir || path.resolve(userDataDir) === path.resolve(legacyUserDataDir)) return;
  for (const legacyDir of [
    botProfileDir(legacyUserDataDir, botId),
    path.join(legacyUserDataDir, 'bot-skills', botDirName(botId)),
  ]) {
    if (await legacyOwnerClaimMatches(legacyDir, userDataDir)) {
      await withBotSkillRuntimeReleased(legacyDir, async () => {
        assertWritable?.();
        await fs.rm(legacyDir, { recursive: true, force: true });
      });
    }
  }
}

export interface BotProfileFolderSeed {
  identitySource: string;
  userContextSource: string;
  config: Record<string, unknown>;
}

export async function seedMissingBotProfileFiles(
  userDataDir: string,
  botId: string,
  seed: BotProfileFolderSeed,
  assertWritable?: () => void,
): Promise<boolean> {
  const at = (relative: string) => resolveInside(userDataDir, botId, relative);
  await writeTextIfAbsent(at(SLOT.userContext), seed.userContextSource, assertWritable);
  await writeTextIfAbsent(at(SLOT.config), `${JSON.stringify(withoutVolatileConfig(seed.config), null, 2)}\n`, assertWritable);
  return writeTextIfAbsent(at(SLOT.soul), seed.identitySource, assertWritable);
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
  assertWritable?: () => void,
): Promise<BotProfileFolderMigration> {
  const skillAdmission = legacyUserDataDir && path.resolve(legacyUserDataDir) !== path.resolve(userDataDir)
    ? captureBotSkillMigrationAdmission(userDataDir) : undefined;
  await migrateLegacyBotProfileFolder(userDataDir, legacyUserDataDir, botId, assertWritable);
  const soulPath = resolveInside(userDataDir, botId, SLOT.soul);
  const at = (relative: string) => resolveInside(userDataDir, botId, relative);
  let seeded = false;
  let seedFailure: unknown = null;
  try {
    await fs.access(soulPath);
  } catch {
    try {
      seeded = await seedMissingBotProfileFiles(userDataDir, botId, seed, assertWritable);
    } catch (cause) {
      seedFailure = cause;
    }
  }
  try {
    await pruneVolatileConfig(at(SLOT.config), assertWritable);
  } catch (cause) {
    seedFailure ??= cause;
  }

  const skillsMoved = await migrateBotSkillsIntoProfileFolder(userDataDir, botId, legacyUserDataDir, assertWritable, skillAdmission);
  if (seedFailure !== null) throw seedFailure;
  return { seeded, skillsMoved };
}

export async function migrateLegacyBotProfileFolder(
  ownerRoot: string,
  legacyUserDataDir: string | undefined,
  botId: string,
  assertWritable?: () => void,
): Promise<boolean> {
  if (!legacyUserDataDir || path.resolve(ownerRoot) === path.resolve(legacyUserDataDir)) return false;
  const source = botProfileDir(legacyUserDataDir, botId);
  const target = botProfileDir(ownerRoot, botId);
  const receipt = path.join(target, BOT_HOME_RECEIPT);
  const previous = await profileSkillReceipt(target);
  if (previous === 'settled' || (previous === 'separate' && await entry(path.join(target, BOT_SKILL_HOME_RECEIPT)))) return false;
  try {
    await fs.access(source);
  } catch {
    return false;
  }
  if (await claimLegacyOwner(source, ownerRoot, assertWritable) !== 'current') return false;
  if (!await entry(path.join(target, BOT_SKILL_HOME_RECEIPT)) && BOT_SKILL_SLOTS.some(slot => isRealSkillSlot(source, slot))) {
    const admission = captureBotSkillMigrationAdmission(ownerRoot);
    const check = () => { assertWritable?.(); admission.assertWritable(); };
    await migrateHostBotSkillHomeExclusively({
      ownerRoot, profileRoot: legacyUserDataDir, botId, ownerId: admission.ownerId, assertWritable: check,
      verifyBot: () => admission.verifyBot(botId), readProjectMode: () => admission.readProjectMode(botId),
    }, true);
    check();
    if (!await entry(path.join(target, BOT_SKILL_HOME_RECEIPT))) {
      throw new BotSkillMigrationAdmissionError('MIGRATION_WORKSPACE_UNAVAILABLE');
    }
  }
  if (previous === 'separate') return false;
  assertWritable?.();
  await fs.mkdir(path.dirname(target), { recursive: true });
  const staging = `${target}.migrating-${process.pid}-${(writeSeq += 1)}`;
  assertWritable?.();
  await fs.rm(staging, { recursive: true, force: true });
  try {
    await copyRegularTree(source, staging, isLegacySkillSlot, assertWritable);
    let changed: boolean;
    try {
      assertWritable?.();
      await fs.rename(staging, target);
      changed = true;
    } catch {
      assertWritable?.();
      await fs.mkdir(target, { recursive: true });
      changed = (await mergeMissingTree(staging, target, assertWritable)) > 0;
    }
    await writeBotHomeMigrationReceipt(receipt, assertWritable);
    return changed;
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

async function copyRegularTree(
  source: string, target: string, skip?: (relative: string) => boolean, assertWritable?: () => void,
): Promise<void> {
  const sourceStat = await fs.lstat(source);
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
    throw new BotProfileFolderError('INVALID_ARGS', 'legacy Bot Home must be a real directory');
  }
  assertWritable?.();
  await fs.mkdir(target, { recursive: true });
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    if (isLegacyOwnerClaimFile(entry.name) || skip?.(entry.name)) continue;
    if (entry.isSymbolicLink()) continue;
    const sourcePath = path.join(source, entry.name);
    const targetPath = path.join(target, entry.name);
    if (entry.isDirectory()) {
      await copyRegularTree(sourcePath, targetPath, skip && (relative => skip(`${entry.name}/${relative}`)), assertWritable);
    } else if (entry.isFile()) {
      assertWritable?.();
      await fs.copyFile(sourcePath, targetPath);
    }
  }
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

async function profileSkillReceipt(home: string): Promise<'absent' | 'separate' | 'settled'> {
  const receipt = path.join(home, BOT_HOME_RECEIPT);
  const stat = await fs.lstat(receipt).catch(missingLegacyPath);
  if (!stat) return 'absent';
  if (!stat.isFile() || stat.size > 1024) return 'settled';
  const file = await readBoundedFileNoFollowWithStat(receipt, 1024, { containWithin: await fs.realpath(home), nonBlocking: true });
  if (file) {
    try {
      const value = JSON.parse(file.bytes.toString('utf8'));
      if (value?.schemaVersion === 1 && value.skillMigration === 'separate') return 'separate';
    } catch {}
  }
  return 'settled';
}

function writeSourceReceipt(receipt: string, assertWritable: () => void) {
  assertWritable();
  mkdirSync(path.dirname(receipt), { recursive: true });
  try { writeFileSync(receipt, '{"schemaVersion":1}\n', { flag: 'wx' }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
}

function legacySkillSources(ownerRoot: string, profileRoot: string, botId: string) {
  const home = botProfileDir(ownerRoot, botId);
  const foreignRoot = path.resolve(profileRoot) !== path.resolve(ownerRoot);
  const legacyHome = foreignRoot ? [{ directory: botProfileDir(profileRoot, botId),
    receipt: path.join(home, BOT_SKILL_HOME_RECEIPT), requiresClaim: true, homeSource: true }] : [];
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

export function isRealSkillSlot(home: string, slot: string): boolean {
  if (!isRealLegacyDirectory(home)) return false;
  let dir = home;
  return slot.split('/').every(part => {
    dir = path.join(dir, part);
    return isRealLegacyDirectory(dir);
  });
}

async function mergeLegacySkillSlots(
  source: string, home: string, assertWritable: () => void, pendingSlugs: Set<string>, projectMode?: boolean, workspace?: string,
): Promise<{ changed: boolean; deferredForWorkspace: boolean }> {
  if (!isRealLegacyDirectory(home)) return { changed: false, deferredForWorkspace: false };
  let changed = false;
  let deferredForWorkspace = false;
  for (const slot of BOT_SKILL_SLOTS) {
    if (!isRealSkillSlot(source, slot)) continue;
    const incoming = path.join(source, slot);
    const targetSlot = slot === 'disabled-skills' || projectMode === undefined
      ? slot : projectMode ? PROJECT_SKILLS_SLOT : 'skills';
    for (const entry of await fs.readdir(incoming, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const slug = entry.name.toLowerCase();
      if (pendingSlugs.has(slug)) {
        deferredForWorkspace = true;
        continue;
      }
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
        if (projectMode && targetSlot === PROJECT_SKILLS_SLOT) {
          pendingSlugs.add(slug);
          deferredForWorkspace = true;
        }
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
        await copyRegularTree(sourceDir, stage);
        assertWritable();
        if (occupied() || !isRealSkillSlot(targetRoot, targetRelative) || !isRealLegacyDirectory(stage)) continue;
        renameSync(stage, path.join(cursor, entry.name));
        changed = true;
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
    }
  }
  return { changed, deferredForWorkspace };
}

export async function readLegacyBotSkillHomes(ownerRoot: string, profileRoot: string, botId: string) {
  const homes: string[] = [];
  let pendingOwnerClaim = false;
  for (const { directory, receipt, requiresClaim, homeSource } of legacySkillSources(ownerRoot, profileRoot, botId)) {
    if (await fs.lstat(receipt).catch(missingLegacyPath)) continue;
    if (homeSource && await profileSkillReceipt(botProfileDir(ownerRoot, botId)) === 'settled') continue;
    if (!isRealLegacyDirectory(path.dirname(directory)) || !isRealLegacyDirectory(directory)) continue;
    const claim = await legacyOwnerClaimStatus(directory, ownerRoot);
    if (!requiresClaim && claim === 'unconfirmed') {
      homes.push(directory);
      continue;
    }
    if (claim === 'current') homes.push(directory);
    pendingOwnerClaim ||= isPendingLegacyClaim(claim);
  }
  return { homes, pendingOwnerClaim };
}

async function migrateHostBotSkillHome(
  ownerRoot: string, profileRoot: string, botId: string, projectMode: boolean | undefined, assertWritable: () => void, workspace?: string,
  beforeProfileImport = false,
): Promise<boolean> {
  const home = botProfileDir(ownerRoot, botId);
  let changed = false;
  const pendingSlugs = new Set<string>();
  for (const { directory: source, receipt, requiresClaim, homeSource } of legacySkillSources(ownerRoot, profileRoot, botId)) {
    if (beforeProfileImport && !homeSource) break;
    if (await fs.lstat(receipt).catch(missingLegacyPath)) continue;
    const profileReceipt = homeSource ? await profileSkillReceipt(home) : 'absent';
    if (profileReceipt === 'settled') continue;
    if (!isRealLegacyDirectory(path.dirname(source)) || !isRealLegacyDirectory(source)) continue;
    const claim = requiresClaim ? await claimLegacyOwner(source, ownerRoot, assertWritable) : await legacyOwnerClaimStatus(source, ownerRoot);
    if (!requiresClaim && claim !== 'current' && claim !== 'unconfirmed') continue;
    if (claim === 'current' || !requiresClaim) {
      assertWritable();
      mkdirSync(home, { recursive: true });
      if (!requiresClaim && (projectMode === false || (projectMode === undefined && path.resolve(ownerRoot) === path.resolve(profileRoot)))) {
        const move = moveScopedLegacySkills(source, home, assertWritable);
        if (move) {
          changed = true;
          if (move === 'moved') writeSourceReceipt(receipt, assertWritable);
          continue;
        }
      }
      const preserveHomeSlots = homeSource && (beforeProfileImport || profileReceipt === 'separate') && projectMode === false;
      const { changed: imported, deferredForWorkspace } = await mergeLegacySkillSlots(source, home, assertWritable, pendingSlugs,
        preserveHomeSlots ? undefined : projectMode, workspace);
      changed ||= imported;
      if (!homeSource && !await importLegacySkillPlugin(source, home, assertWritable)) continue;
      if (deferredForWorkspace) continue;
    }
    if (claim === 'current' || claim === 'foreign' || !requiresClaim) writeSourceReceipt(receipt, assertWritable);
  }
  return changed;
}

function moveScopedLegacySkills(source: string, home: string, assertWritable: () => void): 'moved' | 'plugin-pending' | false {
  const plugin = path.join(source, '.claude-plugin');
  const targetPlugin = path.join(home, '.claude-plugin');
  assertWritable();
  if (!isRealLegacyDirectory(path.dirname(source)) || !isRealLegacyDirectory(home) || !isRealSkillSlot(source, 'skills')
    || BOT_SKILL_SLOTS.some(slot => lstatSync(path.join(home, slot), { throwIfNoEntry: false }))
    || BOT_SKILL_SLOTS.some(slot => slot !== 'skills' && isRealSkillSlot(source, slot))) return false;
  const pluginInfo = lstatSync(plugin, { throwIfNoEntry: false });
  renameSync(path.join(source, 'skills'), path.join(home, 'skills'));
  if (pluginInfo) {
    if (!pluginInfo.isDirectory() || lstatSync(targetPlugin, { throwIfNoEntry: false })) return 'plugin-pending';
    try { renameSync(plugin, targetPlugin); } catch { return 'plugin-pending'; }
  }
  try { rmdirSync(source); } catch {}
  return 'moved';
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

async function writeBotHomeMigrationReceipt(receipt: string, assertWritable?: () => void): Promise<void> {
  const tmp = `${receipt}.tmp-${process.pid}-${(writeSeq += 1)}`;
  assertWritable?.();
  await fs.writeFile(tmp, `${JSON.stringify({ schemaVersion: 1, skillMigration: 'separate', migratedAt: new Date().toISOString() })}\n`, 'utf8');
  try {
    assertWritable?.();
    await fs.rename(tmp, receipt);
  } catch (cause) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw cause;
  }
}

async function mergeMissingTree(staging: string, target: string, assertWritable?: () => void): Promise<number> {
  let moved = 0;
  const entries = await fs.readdir(staging, { withFileTypes: true });
  for (const entry of entries) {
    const sourcePath = path.join(staging, entry.name);
    const targetPath = path.join(target, entry.name);
    assertWritable?.();
    if (entry.isFile()) {
      try {
        await fs.copyFile(sourcePath, targetPath, constants.COPYFILE_EXCL);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw error;
      }
      moved += 1;
      continue;
    }
    if (!entry.isDirectory()) continue;
    try {
      await fs.mkdir(targetPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (!(await fs.lstat(targetPath)).isDirectory()) continue;
    moved += await mergeMissingTree(sourcePath, targetPath, assertWritable);
  }
  return moved;
}

export async function migrateBotSkillsIntoProfileFolder(
  userDataDir: string,
  botId: string,
  legacyUserDataDir?: string,
  assertWritable?: () => void,
  capturedAdmission?: BotSkillMigrationAdmission,
): Promise<boolean> {
  const profileRoot = path.resolve(legacyUserDataDir ?? userDataDir);
  if (profileRoot === path.resolve(userDataDir)) {
    return migrateHostBotSkillHome(userDataDir, profileRoot, botId, undefined, assertWritable ?? (() => {}));
  }
  const admission = capturedAdmission ?? captureBotSkillMigrationAdmission(userDataDir);
  const admit = () => {
    assertWritable?.();
    admission.assertWritable();
  };
  await migrateLegacyBotProfileFolder(userDataDir, legacyUserDataDir, botId, admit);
  return migrateHostBotSkillHomeExclusively({
    ownerRoot: userDataDir, profileRoot, ownerId: admission.ownerId, botId,
    assertWritable: admit, verifyBot: () => admission.verifyBot(botId),
    readProjectMode: () => admission.readProjectMode(botId),
  });
}

export interface BotSkillMigrationScope {
  ownerRoot: string;
  profileRoot: string;
  ownerId: string;
  botId: string;
  readProjectMode: () => Promise<boolean>;
  assertWritable: () => void;
  verifyBot: () => Promise<void>;
}

async function hasPendingLegacySkillSource(ownerRoot: string, profileRoot: string, botId: string): Promise<boolean> {
  const home = botProfileDir(ownerRoot, botId);
  for (const { directory, receipt, homeSource } of legacySkillSources(ownerRoot, profileRoot, botId)) {
    if (await fs.lstat(receipt).catch(missingLegacyPath)) continue;
    if (homeSource && await profileSkillReceipt(home) === 'settled') continue;
    if (isRealLegacyDirectory(path.dirname(directory)) && isRealLegacyDirectory(directory)) return true;
  }
  return false;
}

export async function migrateHostBotSkillHomeExclusively(scope: BotSkillMigrationScope, beforeProfileImport = false): Promise<boolean> {
  const { ownerRoot, profileRoot, ownerId, botId, assertWritable, verifyBot } = scope;
  if (!(await hasPendingLegacySkillSource(ownerRoot, profileRoot, botId))) return false;
  const home = botProfileDir(ownerRoot, botId);
  if (!(await entry(home))) {
    assertWritable();
    await fs.mkdir(home, { recursive: true });
  }
  const ownerIdentity = directoryDeviceInode(ownerRoot, true);
  const homeIdentity = directoryDeviceInode(home);
  const checkTarget = () => {
    assertWritable();
    if (!ownerIdentity || !homeIdentity || directoryDeviceInode(ownerRoot, true) !== ownerIdentity ||
      directoryDeviceInode(home) !== homeIdentity) {
      throw new BotSkillMigrationAdmissionError('MIGRATION_TARGET_CHANGED');
    }
  };
  await assertBotHome(ownerRoot, botId);
  await verifyBot();
  checkTarget();
  return withBotSkillsMigrationLock(profileRoot, ownerId, botId, assertWritable, async () => {
    checkTarget();
    await assertBotHome(ownerRoot, botId);
    await verifyBot();
    const projectMode = await scope.readProjectMode();
    if (beforeProfileImport && projectMode) {
      if (!await entry(path.join(home, 'workspace'))) {
        await recoverProvisionedWorkspace(ownerRoot, botId, checkTarget);
      }
      const current = await captureWorkspaceResources(ownerRoot, botId);
      if (!await entry(current.directory)) {
        checkTarget();
        current.assertCurrent();
        if (isRealSkillSlot(botProfileDir(profileRoot, botId), 'workspace')) {
          await fs.mkdir(current.directory, { recursive: true });
        } else {
          await provisionBotWorkspace(ownerRoot, botId, checkTarget);
        }
      }
    }
    const workspace = projectMode ? await captureWorkspaceResources(ownerRoot, botId) : undefined;
    const checkPlacement = () => { checkTarget(); workspace?.assertCurrent(); };
    checkPlacement();
    return migrateHostBotSkillHome(ownerRoot, profileRoot, botId, projectMode, checkPlacement, workspace?.directory, beforeProfileImport);
  });
}

async function withBotSkillsMigrationLock(
  cindyUserDataDir: string,
  ownerId: string,
  botId: string,
  assertWritable: () => void,
  migrate: () => Promise<boolean>,
): Promise<boolean> {
  const directory = path.join(cindyUserDataDir, '.cindy-bot-skills-locks');
  const key = createHash('sha256').update(JSON.stringify([ownerId, botId])).digest('hex');
  const lock = path.join(directory, `${key}.lock`);
  assertWritable();
  try {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await entry(directory))?.isDirectory()) throw new Error('invalid lock directory');
    await fs.access(directory, constants.W_OK | constants.X_OK);
  } catch (cause) {
    throw new Error('MIGRATION_LOCK_UNAVAILABLE', { cause });
  }
  const acquire = (waitMs?: number) => withSecurityBoundaryLock(lock, {
    label: 'bot-skills-migration',
    beforeAttempt: assertWritable,
    waitMs,
  }, async status => status.held ? migrate() : status.reason);
  let result = await acquire(0);
  if (result === 'busy' && (await entry(lock).catch(() => null))?.isFile()) {
    result = await acquire();
    if (result === 'busy' && (await entry(lock).catch(() => null))?.isFile()) throw new Error('MIGRATION_BUSY');
  }
  if (typeof result === 'boolean') return result;
  throw new Error('MIGRATION_LOCK_UNAVAILABLE');
}
