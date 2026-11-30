/**
 * 个人 IM 机器人「群聊」总表在建任务时的解析（飞书、Telegram、Discord、钉钉、企业微信同一份）。
 *
 * 只在设置页那份个人机器人上接线（伙伴连接与交给伙伴回复时不读）。群主线与话题 lane 都按所属的群取
 * 设置；私聊（路由键不是群 lane）共用一条私聊设置（`IM_CHAT_DM_KEY`，2026-11-30 主人裁决），
 * 没单独设置的项与原来一样走机器人自己的项目与渠道设置。
 *
 * 一个群新任务的设置按这个顺序取（2026-11-23 用户裁决，2026-11-24 推广到各平台）：
 *   - 项目：群单独选的 > 机器人自己的「项目」> 对话目录。
 *   - 模型（含推理强度、来源、执行位置）：群单独设置的 > 群所在项目在「项目与模型」里的那一行
 *     > 渠道「新对话配置」。
 *   - 权限：群单独设置的 > 所在项目的那一行（没填按完全访问，同插件与官方机器人）> 渠道设置。
 *   - 私聊同上；但渠道自己给访客私聊定的档位（Telegram 访客只读）优先，私聊设置不能放宽它。
 * 「项目与模型」的项目名表与解析经 `imProjectPorts` 取用（装配时由 bootstrap 接上）。
 */

import { readImDefaults as readImDefaultSettings } from './runtimePorts.js';
import type { PermissionMode } from '@cindy/maker-core';
import type { ProviderView } from '@cindy/model-providers';

import { IM_CHAT_DM_KEY, type ImChatRoute, type ImChatSettingsChannel } from '../../../shared/imChatSettings.js';
import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';
import { createLogger } from '../../logger.js';
import { imChatIdOfLane, imChatSettingsKeyOfLane } from './chatLanes.js';
import { readImChatSettings } from './chatSettingsStore.js';
import {
  getImProjectPorts,
  imProjectDefaultsForDir,
  imProjectRouteOf,
  liveImProjectDir,
} from './imProjectPorts.js';
import type { ImLaneProjectDefaults, ImLaneRouteOverride, ImSessionNamespace } from './types.js';

const log = createLogger('im/chat-overrides');

/** 这个群（或私聊）固定的模型路由；没设置返回 null。 */
export function imChatRouteOverride(
  channel: ImChatSettingsChannel,
  botId: string,
  userId: string,
): ImLaneRouteOverride | null {
  return readImChatSettings(channel, botId, imChatSettingsKeyOfLane(channel, userId))?.route ?? null;
}

/**
 * 群里新建任务的权限档：这个群单独设置的 > 所在项目的（`projectPermissionMode`，任务确实落在那个
 * 项目里时由调用方传入）> 渠道的。飞书的渠道档是「群聊新建任务权限档」；其他平台没有单独的群档，
 * 返回 null 交回渠道默认。群 ID 用于 `/ctr` 这类只拿得到 chat_id 的入口。
 */
export function imChatPermissionMode(
  channel: ImChatSettingsChannel,
  botId: string | null,
  chatId: string | null,
  projectPermissionMode: PermissionMode | null = null,
): PermissionMode | null {
  const override = botId && chatId ? readImChatSettings(channel, botId, chatId)?.permissionMode : null;
  return override ?? projectPermissionMode ?? (channel === 'feishu' ? readImDefaultSettings('feishu').groupPermissionMode : null);
}

/** 设置页显示用：这个项目此刻解析出的模型路由；模型不可用时为 null。 */
export async function resolveImProjectRoute(alias: string, providers?: ProviderView[] | null): Promise<ImChatRoute | null> {
  const ports = getImProjectPorts();
  if (!ports) return null;
  try {
    return imProjectRouteOf(await ports.resolveProject(alias, providers ?? undefined, { dryRun: true }));
  } catch (err) {
    log.warn(`chat project route unavailable: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

export async function listImProjectProviders(): Promise<ProviderView[] | null> {
  try {
    return (await getImProjectPorts()?.listProviders()) ?? null;
  } catch {
    return null;
  }
}

/**
 * 群任务所在目录正是群选的项目时，这个项目在「项目与模型」里的设置。还留在别的目录里的任务返回
 * null（交给机器人自己的「项目」或渠道设置），直到 `/new` 把它挪进项目。
 */
export function imChatProjectDefaults(
  channel: ImChatSettingsChannel,
  botId: string,
  userId: string,
  workingDir: string,
): ImLaneProjectDefaults | null {
  const chatId = imChatSettingsKeyOfLane(channel, userId);
  const projectDir = readImChatSettings(channel, botId, chatId)?.projectDir;
  if (!projectDir || normalizeWorkingDirForStorage(workingDir) !== projectDir) return null;
  // 群和项目都没给出可用的档位时回到渠道私聊的权限档, 不按更宽的档位跑。
  return imProjectDefaultsForDir(projectDir, `${channel}-group-project`,
    (mode) => readImChatSettings(channel, botId, chatId)?.permissionMode ?? mode
      ?? (channel === 'feishu' && chatId !== IM_CHAT_DM_KEY
        ? readImDefaultSettings('feishu').groupPermissionMode
        : readImDefaultSettings(channel).permissionMode));
}

/**
 * 这个群选的项目目录。项目必须仍在侧栏的本机项目里、目录也还在，否则返回 null（任务落回对话目录），
 * 不按一个已经移除的路径去执行。群没单独选项目返回 null（机器人自己的「项目」由 orchestrator 的包装
 * 在此之上补上）。私聊只有单独选了项目时才给出目录，没选返回 undefined，与原来的私聊完全一样。
 */
export async function imChatWorkingDir(
  channel: ImChatSettingsChannel,
  botId: string,
  userId: string,
): Promise<string | null | undefined> {
  const groupId = imChatIdOfLane(channel, userId);
  const key = groupId ?? IM_CHAT_DM_KEY;
  const projectDir = readImChatSettings(channel, botId, key)?.projectDir;
  if (!projectDir) return groupId ? null : undefined;
  return liveImProjectDir(projectDir, groupId ? `${channel} group ...${groupId.slice(-6)}` : `${channel} direct messages`);
}

/**
 * 给没有自己按群钩子的渠道（Telegram、Discord、钉钉、企业微信）接上「群聊」总表。渠道自己实现了的钩子
 * （飞书）不动；`isCompanion()` 为真（交给伙伴回复）时一律不读，任务归伙伴管。
 */
export function withImChatOverrides(
  channel: ImChatSettingsChannel,
  ns: ImSessionNamespace,
  isCompanion: () => boolean,
): ImSessionNamespace {
  if (ns.routeOverrideFor || ns.laneWorkingDirFor || ns.laneProjectDefaultsFor) return ns;
  const ownPermission = ns.permissionModeFor?.bind(ns);
  const wrapped = Object.create(ns) as ImSessionNamespace;
  wrapped.routeOverrideFor = (botId, userId) => (isCompanion() ? null : imChatRouteOverride(channel, botId, userId));
  wrapped.laneWorkingDirFor = async (botId, userId) =>
    (isCompanion() ? undefined : imChatWorkingDir(channel, botId, userId));
  wrapped.laneProjectDefaultsFor = (botId, userId, workingDir) =>
    (isCompanion() ? null : imChatProjectDefaults(channel, botId, userId, workingDir));
  wrapped.permissionModeFor = (userId, projectPermissionMode, botId) => {
    const own = ownPermission?.(userId, projectPermissionMode, botId) ?? null;
    if (isCompanion() || !botId) return own;
    const chatId = imChatIdOfLane(channel, userId);
    // 只改了模型时 sessionRepo 不再走项目解析, 所以这里要接住项目的权限档, 否则会退回渠道默认(可能更宽)。
    const project = projectPermissionMode ?? null;
    // 私聊: 渠道给访客定的档位(Telegram 访客只读)优先, 私聊设置只在渠道不管时生效, 不能把访客放宽。
    if (!chatId) return own ?? readImChatSettings(channel, botId, IM_CHAT_DM_KEY)?.permissionMode ?? project;
    // 群单独设置的权限盖过渠道钩子; 没设就照旧, 再退到任务所在项目的档位。
    return readImChatSettings(channel, botId, chatId)?.permissionMode ?? own ?? project;
  };
  return wrapped;
}
