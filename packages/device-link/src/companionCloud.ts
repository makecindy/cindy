/**
 * 云端伙伴（docs/product-rules/cloud-companions.md）：把伙伴交给另一台电脑前，先确认那台电脑的
 * Cindy 支持接手云端伙伴。只读能力探测，返回 `{ companionCloud: <版本> }`；老版本没有该 channel →
 * CHANNEL_NOT_ALLOWED，交出方据此拒绝目标（不把伙伴交给接不住它的电脑）。
 *
 * 版本：1 = 能接手伙伴；2 = 另外接受其他电脑发来的「换主力电脑」、合并 Cindy 与合并前同步的请求（下面几个 channel）；
 * 3 = 另外能从伙伴大内容存储恢复资料，允许主力电脑交出超过偏好上限的值；
 * 4 = 另外能运行伙伴 V2（伙伴 = 一个项目）：接手时带上项目规则、项目自动化与项目记忆。低于 4 的目标
 *     标 `outdated`。新版桌面允许确认后按旧方式运行，项目规则和自动化不生效。
 * 5 = 另外能原文恢复超过编辑器 64 KiB 正文限制的导入技能。
 * 6 = 另外在远程交出（`maker:companion-cloud:hand-over`）中支持按草稿绑定的 `actorId` 与当前资料快照版本校验并放行资料更正（`options.profileCorrection`）。
 */
export const COMPANION_CLOUD_CAPS_CHANNEL = 'maker:companion-cloud:caps';
export const COMPANION_CLOUD_VERSION = 6;
/** 主力电脑在远程交出时支持校验并放行资料更正的最低版本。 */
export const COMPANION_CLOUD_PROFILE_REPAIR_HAND_OVER_VERSION = 6;
/** 能原文恢复超出编辑器正文限制的技能的最低版本。 */
export const COMPANION_CLOUD_SKILL_SOURCE_VERSION = 5;
/** Shipped receivers before v5 applied the editor limit to the UTF-8 body of SKILL.md. */
export const COMPANION_CLOUD_LEGACY_SKILL_MAX_BODY_BYTES = 64 * 1024;
/** 能接手伙伴的最低版本。 */
export const COMPANION_CLOUD_RECEIVE_VERSION = 1;
/** 主力电脑接受其他电脑发起换主力电脑的最低版本。 */
export const COMPANION_CLOUD_REMOTE_HAND_OVER_VERSION = 2;
/** 能从伙伴大内容存储恢复资料的最低版本。 */
export const COMPANION_CLOUD_STORE_READ_VERSION = 3;
/** 能完整运行伙伴 V2（项目伙伴）的最低版本。 */
export const COMPANION_CLOUD_TEAMMATE_PROJECT_VERSION = 4;

/**
 * 插件「查看伙伴」(agent.companions) 跨电脑读取（只读）：在伙伴的主力电脑上返回本机伙伴的同一份插件
 * 视图，让其他电脑上的插件看到与本机一致的状态、工作阶段、当前步骤、等主人处理的请求与最新回复。
 * 入参 `[{ version: 1, kind: 'list' }]` 或 `[{ version: 1, kind: 'reply', companionId }]`；
 * 返回 `{ version: 1, companions, sessions, conversations }` 或 `{ version: 1, reply }`（见 desktop
 * pluginCompanionHost）。老版本没有该 channel → CHANNEL_NOT_ALLOWED，查看端退回伙伴列表里的状态。
 */
export const COMPANION_LIVE_CHANNEL = 'maker:companion-live:read';
export const COMPANION_LIVE_VERSION = 1;

/**
 * 在主力电脑上读取伙伴可以换到的电脑（只读，主力电脑视角：发起方自己也在其中）。
 * 入参 `[botId?]`；返回 `CompanionCloudRemoteTarget[]`。接不住 V2 项目的电脑带 `outdated: true`。
 * 提供 botId 时，支持项目计划的云端选项可带确认提示标记。旧端可以忽略该入参和标记。
 */
export const COMPANION_CLOUD_TARGETS_CHANNEL = 'maker:companion-cloud:targets';
/**
 * 请主力电脑把伙伴交给另一台电脑（写）。入参 `[botId, targetDeviceId, options?]`；在主力电脑上走与本机
 * 「主力电脑」设置完全相同的交出流程（先同步对话与资料、确认没有进行中的一轮），返回
 * `CompanionCloudRemoteActionResult`。`options.whenBusy`：伙伴还在回复时 `wait` 等这一轮结束（最多约 4 分钟）、
 * `stop` 先停止再交出；缺省按忙碌拒绝（`BUSY`）。老版本主力电脑忽略第三个参数，按忙碌拒绝。
 */
export const COMPANION_CLOUD_HAND_OVER_CHANNEL = 'maker:companion-cloud:hand-over';
/** 交出可能先等这一轮结束（约 4 分钟），再把积压对话与全部资料传完；给足执行预算与回程余量。 */
export const COMPANION_CLOUD_HAND_OVER_TIMEOUT_MS = 7 * 60_000;

/**
 * 请保留的那个 Cindy 所在的主力电脑把其他 Cindy 合并进来（写）。入参 `[keepBotId, fromBotIds[]]`；
 * 只在本机运行保留的那个 Cindy 时执行（否则 `HOME_CONFLICT`），返回 `{ ok, merged, messages, memories, skills, renamed }`
 * 或 `{ ok:false, code }`。合并要搬对话与附件，给足预算。
 */
export const COMPANION_CLOUD_MERGE_CHANNEL = 'maker:companion-cloud:merge';
export const COMPANION_CLOUD_MERGE_TIMEOUT_MS = 10 * 60_000;

/**
 * 合并前请某个 Cindy 的主力电脑把它的对话积压与全部资料传到服务器（写，不改主力电脑）。入参 `[botId]`；
 * 只在本机是它的主力电脑时执行（否则 `HOME_CONFLICT`），伙伴还在回复时 `BUSY`，返回
 * `CompanionCloudRemoteActionResult`。与交出同一套同步，给同样的预算。
 */
export const COMPANION_CLOUD_FLUSH_CHANNEL = 'maker:companion-cloud:flush';

export interface CompanionCloudCaps {
  companionCloud: number;
  /** A receiver can restore this version without implementing remote hand-over or merge. */
  companionCloudReceive?: number;
}

export interface CompanionCloudRemoteTarget {
  deviceId: string;
  name: string;
  online: boolean;
  /** Selectable target where the companion's project rules and automations do not run. */
  outdated?: boolean;
  /** The V2 buddy has project schedules and this cloud target cannot send desktop notifications. */
  projectAutomationNotice?: true;
}

export interface CompanionOversizedSkill {
  slug: string;
  bodyBytes: number;
}

/** Owner-approved profile field correction sent to the current home during a profile-repair hand-over (v6+). */
export interface CompanionProfileCorrection {
  /** Cloud actor id the repair draft was opened for; required on remote v6 hand-over so a replacement actor is never moved. */
  actorId?: string;
  version: string;
  values: Partial<Record<'identitySource' | 'userContextSource', string>>;
}

export type CompanionCloudRemoteActionResult =
  | { ok: true }
  | {
      ok: false;
      code: string;
      homeDeviceId?: string | null;
      oversizedSkill?: CompanionOversizedSkill;
      handOverFailure?: 'HOME_NOT_READY';
      profileRepairError?: 'changed' | 'invalid';
    };

/** Declared cloud-companion version, or 0 when the answer is not a caps record. */
export function companionCloudCapsVersion(value: unknown): number {
  if (!value || typeof value !== 'object') return 0;
  const version = (value as { companionCloud?: unknown }).companionCloud;
  return typeof version === 'number' && Number.isFinite(version) ? version : 0;
}

/** Receive versions are additive; older Desktop replies contain the bidirectional version. */
export function companionCloudReceiveVersion(value: unknown): number {
  const legacy = companionCloudCapsVersion(value);
  if (!value || typeof value !== 'object') return legacy;
  const version = (value as { companionCloudReceive?: unknown }).companionCloudReceive;
  return typeof version === 'number' && Number.isSafeInteger(version) && version >= 0 ? version : legacy;
}

/** True when the remote answer declares cloud-companion support. */
export function isCompanionCloudCaps(value: unknown): value is CompanionCloudCaps {
  return companionCloudCapsVersion(value) >= COMPANION_CLOUD_RECEIVE_VERSION;
}

/** Remote targets answer, dropping anything malformed. */
export function parseCompanionCloudRemoteTargets(value: unknown): CompanionCloudRemoteTarget[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const { deviceId, name, online, outdated, projectAutomationNotice } = item as Record<string, unknown>;
    if (typeof deviceId !== 'string' || !deviceId || deviceId.length > 200) return [];
    return [{ deviceId, name: typeof name === 'string' ? name.slice(0, 200) : '', online: online === true,
      ...(outdated === true ? { outdated: true } : {}),
      ...(projectAutomationNotice === true ? { projectAutomationNotice: true as const } : {}) }];
  });
}

/** Remote hand-over answer; anything malformed counts as a failure. */
export function parseCompanionCloudRemoteActionResult(value: unknown): CompanionCloudRemoteActionResult {
  if (!value || typeof value !== 'object') return { ok: false, code: 'FAILED' };
  const record = value as Record<string, unknown>;
  if (record.ok === true) return { ok: true };
  const code = typeof record.code === 'string' && /^[A-Z_]{1,40}$/.test(record.code) ? record.code : 'FAILED';
  const homeDeviceId = typeof record.homeDeviceId === 'string' ? record.homeDeviceId : record.homeDeviceId === null ? null : undefined;
  const failure = { ok: false as const, code, ...(homeDeviceId !== undefined ? { homeDeviceId } : {}) };
  if (record.ok === false && record.code === 'FAILED' && record.handOverFailure === 'HOME_NOT_READY') {
    return { ...failure, handOverFailure: 'HOME_NOT_READY' };
  }
  if (record.ok === false && code === 'FAILED' && (record.profileRepairError === 'changed' || record.profileRepairError === 'invalid')) {
    return { ...failure, profileRepairError: record.profileRepairError };
  }
  if (code === 'SKILL_TARGET_OUTDATED' && record.oversizedSkill && typeof record.oversizedSkill === 'object') {
    const { slug, bodyBytes } = record.oversizedSkill as Record<string, unknown>;
    if (typeof slug === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)
      && typeof bodyBytes === 'number' && Number.isSafeInteger(bodyBytes) && bodyBytes > COMPANION_CLOUD_LEGACY_SKILL_MAX_BODY_BYTES) {
      return { ...failure, oversizedSkill: { slug, bodyBytes } };
    }
  }
  return failure;
}
