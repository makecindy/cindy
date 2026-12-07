/**
 * 伙伴的家 —— 每个伙伴一个账号隔离的文件夹。
 *
 * ## 为什么要有它
 *
 * 在这之前,伙伴的身份、用户画像和能力位全部只活在数据库字段里,只能通过设置页
 * 那几个表单改。对照 Hermes:它的每个 agent 就是一个目录(`~/.hermes/` 及
 * `~/.hermes/profiles/<名字>/`),`SOUL.md`、`memories/USER.md`、`skills/` 都是
 * 摊开的文件 —— 用户能用编辑器改、能 diff、能备份。Agent 只写自己的内容目录；
 * Home 根部的身份与宿主策略通过受控入口更新，不能把文件可写等同于权限可写。
 *
 * 所以这里把权威搬到磁盘上。数据库不再是内容的家,只留索引与状态。
 *
 * ## 文件是当前值,版本行是冻结快照
 *
 * 有一处张力必须讲清楚:文件随时可改,而一个正在跑的任务不能中途换身份。
 * 两者的分工是 ——
 *
 *   - **文件** = 当前值。用户在设置页改，或伙伴通过受控内容工具学习，都会落在这里。
 *   - **`bot_profile_versions` 行** = 某一次的冻结快照。任务启动时认版本号,
 *     整轮不变。
 *
 * 于是改完 `SOUL.md` 不会让正在进行的对话当场变身,而是**下一轮生效** ——
 * 这正是契约 9.3 节要的那三种状态里的第三种,不是缺陷。设置页据此显示
 * 「等待下一轮生效」。
 *
 * ## 落在哪
 *
 * `<ownerRoot>/bots/<botId>/`,其中 `ownerRoot` 是当前账号隔离的 userData 根。
 * 不进任何 Git 仓、不落 Session 工作目录(credentials-and-local-storage.md 的
 * 「路径与生命周期」)。
 *
 * ```
 * <ownerRoot>/bots/<botId>/
 *   SOUL.md                     ← 身份。Hermes 同名同义
 *   memories/USER.md            ← 用户画像。Hermes 同路径
 *   system_prompt.md            ← 用户维护的 prompt overlay(有内容才生效,不取代核心协议)
 *   config.json                 ← 旧版兼容副本；运行时权限不再从这里读取，模型路由也不存
 *                                 (模型在伙伴冻结快照与会话上；写入/读取都剥掉，老文件迁移时清理)
 *   .claude-plugin/plugin.json  ← 让整个目录能被 Claude Code 当本地 plugin 挂载
 *   skills/<slug>/SKILL.md      ← 技能。pi 直接 `--skill <这个目录>`
 * ```
 *
 * 这个模块只认上面这几样**有代码消费**的槽。用户或伙伴自己在家里放的其它文件
 * (Hermes 的 `knowledge/`、`preferences/` 之类)照样躺在那儿、照样跟着导出走,
 * 但不由这里建、不由这里读 —— 伙伴知道家在哪、有文件工具,要用就自己去看。
 *
 * ## 一条抄歪了又抄回来的教训
 *
 * 早前这里还有过 `todo.json` 槽和「把 `knowledge/` / `preferences/` 的文件名列进
 * 提示词」的机制,理由写的是「对齐 Hermes」。复核后两条都不成立:
 *
 *   - `todo.json` 在 Hermes 的 agent 代码里**一个字都没有**,它只出现在导出白名单
 *     和迁移工具里 —— 那是旧 OpenClaw 工作区的**遗留状态文件**,是要被清理的东西。
 *     当时是从一份「历史遗留清单」上抄了个文件名,当成了功能。
 *   - `knowledge/` / `preferences/` 在 Hermes 里同样从不进提示词。列名字不给路径,
 *     等于开一张模型打不开的空头支票 —— 跟 botProfileRuntime 里那条
 *     「Project Memory 这些条目打不开」的注释是同一种病。
 *
 * 对 Bot 真正有用的做法是：让它知道自己的 Home 和明确可写内容目录，不把全局目录
 * 清单塞进上下文，也不把宿主权限配置暴露为可写文件。
 *
 * `skills/` 与 `.claude-plugin/` 是从 `<userData>/bot-skills/<botId>/` 整体搬过来
 * 的(见 `migrateBotProfileFolder`)—— 一个伙伴一个家,不该散在两处。技能内容与
 * slug 都不变,挂载路径每次会话现算,没有任何地方持久化过旧路径。
 *
 * ## 边界
 *
 * - `botId` 进路径段前先净化,`..` 与分隔符在这一步止步;
 * - 所有写入都是**先写临时文件再 rename** 的原子替换,断电不会留下半截文件;
 * - 每个文本槽有大小上限,伙伴可以自己写,但不能把用户磁盘写满;
 * - 读取一律容错:文件缺失 / 内容损坏都回落到空值,绝不让一个坏文件卡死伙伴。
 * - Agent 原始文件工具只挂载 workspace；memories / skills 由宿主的类型化工具写入，
 *   Home 根部不进入 writableDirs。
 */

import { constants, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, promises as fs, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  assertWorkspaceMoveReady,
  provisionDecoupledWorkspace,
} from '../workspace-migration/service.js';
import { readBuddyWorkspaceRootForOwner } from '../buddy-workspace-settings.js';
import { stageExclusiveFileSync } from '../utils/atomicWriteFile.js';
import { readBoundedFileNoFollowWithStat } from '../utils/readBoundedFile.js';
import { publishLegacyBotFile } from './legacyBotFilePublication.js';
import { BOT_SKILL_SLOTS, botSkillSlot, isBotSkillTouched, logBotSkillMigrationConflict } from './botSkillMigrationState.js';

import { teammateFolderName } from '@cindy/maker-shared/teammate-project';

/** 原子写的临时文件序号,进程内自增 —— 见 writeTextAtomic 里的并发说明。 */
let writeSeq = 0;
/**
 * link 报这些错误码表示这个文件系统不支持硬链接:Linux 的 vfat / exFAT 报 EPERM,
 * macOS 与部分网络盘报 ENOTSUP / EOPNOTSUPP,Windows 的 FAT 系列经 libuv 映射为 EISDIR。
 */
const HARD_LINK_UNSUPPORTED_CODES = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EISDIR']);
const LEGACY_OWNER_CLAIM = '.cindy-owner-claim-v1.json';

/** 单个文本槽的上限。灵魂与画像是「说明」,不是知识库。 */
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

/**
 * botId 进的是路径段,不能带分隔符或 `..`。
 * 与 botSkillStore 的 `botDirName` 同一套规则 —— 两边指向同一个目录,净化口径
 * 必须逐字一致,否则搬家会搬到另一个名字下面去。
 */
function botDirName(botId: string): string {
  const trimmed = botId.trim();
  if (!trimmed) throw new BotProfileFolderError('INVALID_ARGS', 'botId required');
  const safe = teammateFolderName(trimmed);
  if (!safe) {
    throw new BotProfileFolderError('INVALID_ARGS', 'botId is not usable as a directory name');
  }
  return safe;
}

/** 一个伙伴的家。 */
export function botProfileDir(userDataDir: string, botId: string): string {
  return path.join(userDataDir, 'bots', botDirName(botId));
}

/**
 * Stable unbound work area shared by every physical Session of one Bot.
 * It is part of the Bot home, so Session replacement must never remove it.
 */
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

/** Chat-only grants share neither the Bot Home nor a plan's project directory. */
export async function ensureBotChatOnlyWorkspaceDir(
  userDataDir: string,
  botId: string,
  routeKey: string,
): Promise<string> {
  const workspace = path.join(userDataDir, 'chat-workspaces', createHash('sha256').update(routeKey + ':' + botId).digest('hex'));
  await fs.mkdir(workspace, { recursive: true });
  return workspace;
}

/** Bot 长期记忆与 USER.md 共处一个可浏览目录；存储层会忽略 USER.md。 */
export function botProfileMemoryDir(userDataDir: string, botId: string): string {
  return path.join(botProfileDir(userDataDir, botId), 'memories');
}

/**
 * Agent 的原始文件工具只拿 workspace，不拿整个 Home。memories / skills 虽然也在
 * Home 内，但只能经宿主的类型化 Memory / Skill 接口写入：这样既不会把 fts.db、
 * 迁移 receipt 等内部文件暴露给模型，也不能用 symlink 把宿主写操作引到 Home 外。
 */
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

/** 家里的固定成员。相对路径,拼接前都会过 `resolveInside`。 */
const SLOT = {
  soul: 'SOUL.md',
  userContext: path.join('memories', 'USER.md'),
  systemPrompt: 'system_prompt.md',
  config: 'config.json',
} as const;

/** 解析并断言目标仍在这个伙伴的家里面 —— 路径穿越在这里止步。 */
function resolveInside(userDataDir: string, botId: string, relative: string): string {
  const root = path.resolve(botProfileDir(userDataDir, botId));
  const resolved = path.resolve(root, relative);
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new BotProfileFolderError('INVALID_ARGS', `unsafe path: ${relative}`);
  }
  return resolved;
}

/** 读一个文本槽。缺失或读不动一律当空,不抛 —— 坏文件不该卡死伙伴。 */
async function readTextSlot(absPath: string, strict = false): Promise<string> {
  try {
    return await fs.readFile(absPath, 'utf8');
  } catch (error) {
    // Strict readers (cloud sync) must not mistake an unreadable file for an empty one.
    if (strict && (error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    return '';
  }
}

/**
 * 原子写:先写同目录下的临时文件,再 rename 顶上去。
 *
 * 直接 `writeFile` 的话,写到一半断电会留下一个**半截的 SOUL.md** —— 伙伴下次
 * 启动就带着半句话的身份。rename 在同一文件系统上是原子的,要么旧的要么新的。
 */
async function writeTextAtomic(absPath: string, content: string): Promise<void> {
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > BOT_PROFILE_TEXT_MAX_BYTES) {
    throw new BotProfileFolderError(
      'TEXT_TOO_LARGE',
      `content exceeds ${BOT_PROFILE_TEXT_MAX_BYTES} bytes`,
    );
  }
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  /*
    临时文件名要**每次都不同**。只带 pid 的话,同一进程里两处并发写同一个槽
    (设置页保存 + 开新任务时的对账派生)会用同一个临时名:后写的内容可能在前一个
    rename 之前把临时文件覆盖掉,于是「先保存的那次」落盘的其实是另一次的内容。
    文件不会损坏,但会静默丢一次保存。
  */
  const tmp = `${absPath}.tmp-${process.pid}-${(writeSeq += 1)}`;
  await fs.writeFile(tmp, content, 'utf8');
  try {
    await fs.rename(tmp, absPath);
  } catch (cause) {
    // rename 失败时别把临时文件留在伙伴的家里 —— 那是用户会打开看的目录。
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw cause;
  }
}

/**
 * 「不存在才创建」:补种不能覆盖用户已有的文件,也不能留下写到一半的文件(半截
 * SOUL.md 会被对账当成正式身份收进数据库)。内容总是先完整写进临时文件,目标路径上
 * 只会出现完整内容。返回是否真的创建了。
 *
 * 常见文件系统:用 link 把临时文件挂到目标 —— 目标已存在时报 EEXIST 而不是替换,
 * 原子且不替换。
 *
 * 不支持硬链接的文件系统(exFAT、部分网络盘):Node 不提供 NOREPLACE 的 rename,不存在
 * 既原子又不替换的写法。这里确认目标不存在后 rename:崩溃时目标要么不存在要么完整,
 * 不需要任何「写到一半」的猜测与恢复;代价是确认与 rename 两次系统调用之间若有人恰好
 * 新建了同名文件会被替换 —— 只在这类文件系统、只在该文件本来缺失时存在。所以只有 link
 * 明确报「不支持硬链接」时才走这条回退;权限、空间、I/O 等其他错误原样抛出,这次不补种。
 */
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

/** 一份摊开的伙伴档案。 */
export interface BotProfileFolderContent {
  /** 身份(SOUL.md)。 */
  identitySource: string;
  /** 用户画像(memories/USER.md)。 */
  userContextSource: string;
  /** 整段系统提示词覆盖。空 = 不覆盖,走默认组装。 */
  systemPromptOverride: string;
  /** 能力位与展示元数据(config.json)。解析不出来时是空对象。 */
  config: Record<string, unknown>;
}

function parseJsonOr<T>(raw: string, fallback: T, accept: (value: unknown) => boolean): T {
  if (!raw.trim()) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    return accept(parsed) ? (parsed as T) : fallback;
  } catch {
    // 用户手改坏了 config.json 不该让伙伴起不来:回落到空,由上层用数据库里的
    // 冻结快照继续跑,并在设置页显示真实状态。
    return fallback;
  }
}

/**
 * 模型路由不是「家」里的值：真正的路由存在伙伴冻结快照和会话上。
 * 早先播种时把当时那组 `harness/model/...` 一并写了进去，之后永不同步，
 * 于是文件一直指着伙伴早已不用的型号（2026-11-28 就是按它报错了模型名）。
 * 所以现在：写入时剥掉，读取时也不返回，已有文件在下一次迁移时清理。
 */
const VOLATILE_CONFIG_KEYS: readonly string[] = [
  'harness', 'providerId', 'model', 'effort', 'fastMode', 'agentDeviceId',
  'modelOverride', 'modelChain', 'modelChainOverride',
];

function isConfigRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 去掉模型路由字段；没有这些字段时原样返回同一个对象。 */
function withoutVolatileConfig(config: Record<string, unknown>): Record<string, unknown> {
  if (!VOLATILE_CONFIG_KEYS.some(key => key in config)) return config;
  return Object.fromEntries(Object.entries(config).filter(([key]) => !VOLATILE_CONFIG_KEYS.includes(key)));
}

/** 清掉已有 config.json 里的模型路由字段：内容没变就不写，解析失败保持用户原文。 */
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
  // 读一遍再写是两步：中间用户可能在编辑器里保存了别的字段。写前再确认一次内容没变，
  // 变了就是用户的新内容，放弃清理而不是盖回去。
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

/** 只写传进来的那几项,没传的原样不动。 */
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

/** 删掉整个家(伙伴被永久删除时)。不存在时静默返回。 */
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
  /** 这次是不是真的建了家(false = 本来就有,什么都没动)。 */
  seeded: boolean;
  /** 技能是不是从 `bot-skills/` 搬过来了。 */
  skillsMoved: boolean;
}

/**
 * 把一个伙伴的家建起来 —— 幂等,已经有 `SOUL.md` 就整个跳过。
 *
 * 两件事:
 *
 *   1. 用数据库里的当前值播种 `SOUL.md` / `memories/USER.md` / `config.json`。
 *      **只在没有 SOUL.md 时做**,且只补缺失的那几个文件,绝不覆盖用户已经改过的文件。
 *      SOUL.md 最后写:它在就代表家已建好,其他槽写失败时下次仍会重试补种。
 *   2. 把 `<userData>/bot-skills/<botId>/` 整个搬成 `<家>/skills` 的邻居
 *      (`.claude-plugin/` 一并带走)。一个伙伴一个家,不该散在两处。
 *
 * 搬家用 rename,同一文件系统上原子且瞬时。目标已存在(重复迁移、或用户手工建过)
 * 时保留目标、不动源,宁可留一份孤儿也不覆盖用户的技能。
 */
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
    // Seed only what is missing, each slot with an atomic create-if-absent: a hand-edited
    // USER.md or config.json next to a missing SOUL.md — or a file the user saves in an
    // editor at this very moment — is the user's content and must not be reset.
    // SOUL.md goes last: its presence is what marks the Home as seeded, so if a sibling
    // slot fails the next run still sees SOUL.md missing and retries, instead of
    // reconciling an absent USER.md as an emptied user profile.
    try {
      await writeTextIfAbsent(at(SLOT.userContext), seed.userContextSource);
      await writeTextIfAbsent(at(SLOT.config), `${JSON.stringify(withoutVolatileConfig(seed.config), null, 2)}\n`);
      seeded = await writeTextIfAbsent(soulPath, seed.identitySource);
    } catch (cause) {
      seedFailure = cause;
    }
  }
  // A Home that already exists may still carry the model name it was seeded with; drop it
  // once so the folder stops claiming a route the buddy no longer uses.
  try {
    await pruneVolatileConfig(at(SLOT.config));
  } catch (cause) {
    seedFailure ??= cause;
  }

  // Skills move regardless: a seeding failure (e.g. disk full) must not also strand the
  // Bot's legacy skills.
  const skillsMoved = await migrateBotSkillsIntoProfileFolder(userDataDir, botId, legacyUserDataDir);
  if (seedFailure !== null) throw seedFailure;
  return { seeded, skillsMoved };
}

/**
 * Copy the pre-owner Home into the active owner's namespace exactly once.
 * Source data is intentionally retained for rollback and for another owner
 * whose database can independently prove the same Bot id belongs to it.
 */
export async function migrateLegacyBotProfileFolder(
  ownerRoot: string,
  legacyUserDataDir: string | undefined,
  botId: string,
  assertWritable?: () => void,
  projectMode?: boolean,
  workspace?: string,
): Promise<boolean> {
  if (!legacyUserDataDir || path.resolve(ownerRoot) === path.resolve(legacyUserDataDir)) return false;
  const source = botProfileDir(legacyUserDataDir, botId);
  const target = botProfileDir(ownerRoot, botId);
  const receipt = path.join(target, '.cindy-home-migration-v1.json');
  if (assertWritable) {
    if (await fs.lstat(receipt).catch(missingLegacyPath)) return false;
    if (!isRealLegacyDirectory(path.dirname(source)) || !isRealLegacyDirectory(source)) return false;
    const claim = await claimLegacyOwner(source, ownerRoot, assertWritable);
    if (claim === 'foreign') {
      writeSourceReceipt(receipt, assertWritable);
      return false;
    }
    if (claim !== 'current') return false;
    await mergeLegacyDirectory(source, target, assertWritable, legacyPublicationRoot(ownerRoot), isLegacySkillSlot, workspace);
    await mergeLegacySkillSlots(source, target, assertWritable, projectMode, workspace);
    writeSourceReceipt(receipt, assertWritable);
    return true;
  }
  try {
    await fs.access(receipt);
    return false;
  } catch {
    // No completed migration receipt yet.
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
      // A memory store may have created `<home>/memories` before Profile
      // hydration. Merge only missing legacy entries and never overwrite the
      // new authoritative Home or a concurrent migration.
      await fs.mkdir(target, { recursive: true });
      changed = (await mergeMissingTree(staging, target)) > 0;
    }
    const skillsChanged = await mergeLegacySkillSlots(source, target, () => {});
    await writeBotHomeMigrationReceipt(receipt);
    return changed || skillsChanged;
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Copy a legacy tree without ever following symlinks. Legacy Bot Homes were raw-writable,
 * so a link inside memories/skills cannot be trusted as a host-owned migration source.
 */
async function copyRegularTree(source: string, target: string, skip?: (relative: string) => boolean): Promise<void> {
  const sourceStat = await fs.lstat(source);
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
    throw new BotProfileFolderError('INVALID_ARGS', 'legacy Bot Home must be a real directory');
  }
  await fs.mkdir(target, { recursive: true });
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    if (isLegacyOwnerClaimFile(entry.name) || skip?.(entry.name)) continue;
    if (entry.isSymbolicLink()) continue;
    const sourcePath = path.join(source, entry.name);
    const targetPath = path.join(target, entry.name);
    if (entry.isDirectory()) {
      await copyRegularTree(sourcePath, targetPath, skip && (relative => skip(`${entry.name}/${relative}`)));
    } else if (entry.isFile()) {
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

/** Publish one file at a time, preserving both the retained source and any newer target. */
async function mergeLegacyDirectory(source: string, target: string, assertWritable: () => void,
  intentRoot?: string,
  skip?: (name: string) => boolean,
  workspace?: string,
): Promise<void> {
  const metadata = await fs.lstat(source).catch(missingLegacyPath);
  if (!metadata?.isDirectory()) return;
  const targetStat = await fs.lstat(target).catch(missingLegacyPath);
  if (targetStat && !targetStat.isDirectory()) return;
  assertWritable();
  mkdirSync(target, { recursive: true });
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    if (isLegacyOwnerClaimFile(entry.name) || skip?.(entry.name)) continue;
    const from = path.join(source, entry.name);
    const to = workspace && entry.name === 'workspace' && entry.isDirectory() ? workspace : path.join(target, entry.name);
    if (entry.isDirectory()) await mergeLegacyDirectory(from, to, assertWritable, intentRoot,
      skip && (relative => skip(`${entry.name}/${relative}`)));
    else if (entry.isFile()) publishLegacyBotFile(from, to, assertWritable, intentRoot);
  }
}

function legacyPublicationRoot(ownerRoot: string): string {
  const root = path.join(ownerRoot, '.cindy-legacy-file-publication-v1');
  const status = lstatSync(root, { throwIfNoEntry: false });
  if (status && !status.isDirectory()) throw new Error('Invalid legacy file publication directory');
  return root;
}

function missingLegacyPath(error: NodeJS.ErrnoException): undefined {
  if (error.code === 'ENOENT') return undefined;
  throw error;
}

const BOT_SKILL_SCOPED_RECEIPT = '.cindy-bot-skill-scoped-v1.json';
const BOT_SKILL_GLOBAL_RECEIPT = '.cindy-bot-skill-global-v1.json';

function writeSourceReceipt(receipt: string, assertWritable: () => void) {
  assertWritable();
  mkdirSync(path.dirname(receipt), { recursive: true });
  try { writeFileSync(receipt, '{"schemaVersion":1}\n', { flag: 'wx' }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
}

function legacySkillSources(ownerRoot: string, profileRoot: string, botId: string) {
  const home = botProfileDir(ownerRoot, botId);
  const scoped = path.join(ownerRoot, 'bot-skills', botDirName(botId));
  const global = path.join(profileRoot, 'bot-skills', botDirName(botId));
  const sources = [{ directory: scoped, receipt: path.join(home, BOT_SKILL_SCOPED_RECEIPT), requiresClaim: false }];
  if (path.resolve(global) !== path.resolve(scoped)) {
    sources.push({ directory: global, receipt: path.join(home, BOT_SKILL_GLOBAL_RECEIPT), requiresClaim: true });
  }
  return sources;
}

function isRealLegacyDirectory(directory: string): boolean {
  try { return lstatSync(directory).isDirectory(); }
  catch (error) { return missingLegacyPath(error as NodeJS.ErrnoException) ?? false; }
}

const PROJECT_SKILLS_SLOT = 'workspace/.agents/skills';
// A legacy source can contain both states. Its disabled entry wins; slots
// already in the owner's Home always win over any legacy source.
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
): Promise<boolean> {
  if (!isRealLegacyDirectory(home)) return false;
  let changed = false;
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
      if (!isRealLegacyDirectory(targetRoot)) continue;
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
        await mergeLegacyDirectory(sourceDir, stage, assertWritable);
        assertWritable();
        if (occupied() || !isRealSkillSlot(targetRoot, targetRelative) || !isRealLegacyDirectory(stage)) continue;
        renameSync(stage, path.join(cursor, entry.name));
        changed = true;
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
    }
  }
  return changed;
}

export async function readLegacyBotSkillHomes(ownerRoot: string, profileRoot: string, botId: string) {
  const homes: string[] = [];
  let pendingOwnerClaim = false;
  for (const { directory, receipt, requiresClaim } of legacySkillSources(ownerRoot, profileRoot, botId)) {
    if (await fs.lstat(receipt).catch(missingLegacyPath)) continue;
    if (!isRealLegacyDirectory(path.dirname(directory)) || !isRealLegacyDirectory(directory)) continue;
    const claim = requiresClaim ? await legacyOwnerClaimStatus(directory, ownerRoot) : 'current';
    if (claim === 'current') homes.push(directory);
    pendingOwnerClaim ||= isPendingLegacyClaim(claim);
  }
  return { homes, pendingOwnerClaim };
}

/** Only the owner lifecycle or an admitted write can claim and migrate old Skill directories. */
export async function migrateHostBotSkillHome(
  ownerRoot: string, profileRoot: string, botId: string, projectMode: boolean | undefined, assertWritable: () => void, workspace?: string,
): Promise<boolean> {
  const home = botProfileDir(ownerRoot, botId);
  let changed = false;
  for (const { directory: source, receipt, requiresClaim } of legacySkillSources(ownerRoot, profileRoot, botId)) {
    if (await fs.lstat(receipt).catch(missingLegacyPath)) continue;
    if (!isRealLegacyDirectory(path.dirname(source)) || !isRealLegacyDirectory(source)) continue;
    const claim = requiresClaim ? await claimLegacyOwner(source, ownerRoot, assertWritable) : 'current';
    if (claim === 'current') {
      assertWritable();
      mkdirSync(home, { recursive: true });
      const imported = await mergeLegacySkillSlots(source, home, assertWritable, projectMode, workspace);
      changed ||= imported;
      await mergeLegacyDirectory(path.join(source, '.claude-plugin'), path.join(home, '.claude-plugin'), assertWritable, legacyPublicationRoot(ownerRoot));
    }
    if (claim === 'current' || claim === 'foreign') writeSourceReceipt(receipt, assertWritable);
  }
  return changed;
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

/** Move only missing staging entries into target; existing authoritative files win. */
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
      // Existing target or a concurrent writer: inspect before descending.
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

/**
 * 只搬技能,不碰档案内容 —— 因此**不需要数据库**。
 *
 * 分出来是因为触发时机不同:技能层(`botSkillService`)每次读写技能前都要保证
 * 已经搬完,而它拿不到、也不该去拿伙伴的身份文本。档案播种由 IPC 写入口负责。
 *
 * 幂等:同一个 slug 在新家已有版本时,保留新家的内容和启停状态。
 * 返回 true 表示这次真的搬了。
 */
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
