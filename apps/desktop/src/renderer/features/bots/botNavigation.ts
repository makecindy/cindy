import { extractIpcError } from '@/utils/ipcError';
import type { CompanionCloudSnapshot } from '../../../shared/companionCloud';
import type { BotProfile } from './botStore';
import { canonicalBotSession } from './botSessionOwners';
import { localCompanionNeedsRecovery, withoutShadowedBots } from './companionCloudPresentation';

/**
 * Route state for a sidebar open that skipped `/bots/:botId`. If the session
 * gate's fresh read disagrees with the roster, it hands back to that page so the
 * main-chat validation and repair still run.
 */
export const BOT_DIRECT_ENTRY_STATE = { botDirectEntry: true } as const;

export function isBotDirectEntryState(state: unknown): boolean {
  return !!state && typeof state === 'object' && (state as { botDirectEntry?: unknown }).botDirectEntry === true;
}

/**
 * Where a sidebar click on a local companion goes. The roster only projects
 * links whose Session row still exists, with that row's status, so an active
 * profile with an active main chat opens the chat directly. Anything else
 * (missing, deleted or archived main chat, inactive profile, pending invitation)
 * keeps the `/bots/:botId` hand-off, which validates and repairs.
 */
export function botOpenRoute(bot: BotProfile): { to: string; state?: typeof BOT_DIRECT_ENTRY_STATE } {
  const botRoute = `/bots/${encodeURIComponent(bot.id)}`;
  const main = canonicalBotSession(bot);
  const invitationPending = !!bot.invitation && bot.invitation.stage !== 'ready' && !bot.canonicalSessionId;
  if (bot.status !== 'active' || invitationPending || !main || main.status !== 'active') return { to: botRoute };
  return { to: `${botRoute}/session/${encodeURIComponent(main.id)}`, state: BOT_DIRECT_ENTRY_STATE };
}

/** Keyboard bindings name the profile, so list order, title and task order are immaterial. */
export function companionShortcutRoute(bots: readonly BotProfile[], botId: string) {
  const bot = bots.find(profile => profile.id === botId);
  if (!bot) return null;
  const route = botOpenRoute(bot);
  return route.state ? { to: route.to, state: { ...route.state, companionShortcut: true } } : null;
}

/** Navigation is by stable profile ID, never by the display name or portrait. */
export function botEntryTarget(bots: readonly BotProfile[], lastBotId?: string): BotProfile | null {
  const available = bots.filter(bot => bot.status !== 'archived' && bot.status !== 'deleting');
  const remembered = available.find(bot => bot.id === lastBotId);
  if (remembered) return remembered;
  const byCreation = [...available].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  return byCreation.find(bot => bot.templateId === 'cindy')
    ?? byCreation[0]
    ?? null;
}

/**
 * 打开一个伙伴默认就是打开 TA 的对话，但有两种时候不能抢跑：
 *
 * - `settingsOpen`：用户要看的是设置页，不是对话。
 * - `addRequested`：URL 上还带着老的 `?add=1`（阵容还是模态那阵子的深链）。
 *   这一帧正在被重定向到 `/bots/roster`，此时再去建/跳主任务，用户会先被扔进
 *   一个对话再被拽走。
 *
 * 阵容页面化之后不再有「模态开着」这一态，所以 `addOpen` 不复存在。
 */
export function shouldDeferCanonicalBotSessionNavigation(input: {
  settingsOpen: boolean;
  addRequested: boolean;
}): boolean {
  return input.settingsOpen || input.addRequested;
}

/** Hardware binds ready profiles from the local roster, including legacy profiles. */
export function canBindBotConversation(bot: BotProfile): boolean {
  return bot.enabled
    && (bot.status === undefined || bot.status === 'active')
    && (!bot.invitation || bot.invitation.stage === 'ready' || !!bot.canonicalSessionId);
}

/**
 * Hardware key presses match sidebar clicks for local buddies: paused or error
 * buddies still open their conversation view so the user can read history or
 * resume them; archived, deleting, or unfinished-invitation profiles cannot open.
 */
export function canOpenHardwareBotConversation(bot: BotProfile): boolean {
  return bot.status !== 'archived'
    && bot.status !== 'deleting'
    && (!bot.invitation || bot.invitation.stage === 'ready' || !!bot.canonicalSessionId);
}

/**
 * Resolve where a Work Louder "Open buddy" press navigates.
 *
 * - Explicit remote device bindings route through `/bots/remote/:deviceId/:botId`
 *   (unless the device was revoked, or a cloud buddy moved home back here).
 * - Cloud buddies whose home moved to another computer or whose local copy needs
 *   recovery follow `/bots/remote/:homeDeviceId/:botId` instead of failing locally.
 * - Local buddies open through `botOpenRoute` (including paused/error buddies).
 */
export function resolveHardwareBotNavigationTarget(
  action: { botId: string; deviceId?: string },
  input: {
    localBots: readonly BotProfile[];
    cloud: CompanionCloudSnapshot;
    revokedDeviceIds: ReadonlySet<string>;
  },
): { to: string; state?: typeof BOT_DIRECT_ENTRY_STATE } | null {
  const { cloud, localBots, revokedDeviceIds } = input;
  const cloudActor = cloud.enabled
    ? cloud.actors.find((actor) => actor.externalId === action.botId)
    : undefined;
  const cloudHomeDeviceId = cloudActor?.homeDeviceId ?? null;
  const isLocalRecovery = localCompanionNeedsRecovery(cloud, action.botId);

  if (action.deviceId && action.deviceId !== cloud.selfDeviceId) {
    if (cloudHomeDeviceId && cloudHomeDeviceId === cloud.selfDeviceId && !isLocalRecovery) {
      const local = withoutShadowedBots(localBots, cloud).find(
        (profile) => profile.id === action.botId && canOpenHardwareBotConversation(profile),
      );
      if (local) return botOpenRoute(local);
    }
    const targetDeviceId =
      cloudHomeDeviceId && (cloudHomeDeviceId !== cloud.selfDeviceId || isLocalRecovery)
        ? cloudHomeDeviceId
        : action.deviceId;
    if (revokedDeviceIds.has(targetDeviceId)) return null;
    return {
      to: `/bots/remote/${encodeURIComponent(targetDeviceId)}/${encodeURIComponent(action.botId)}`,
    };
  }

  if (cloudHomeDeviceId && (cloudHomeDeviceId !== cloud.selfDeviceId || isLocalRecovery)) {
    if (revokedDeviceIds.has(cloudHomeDeviceId)) return null;
    return {
      to: `/bots/remote/${encodeURIComponent(cloudHomeDeviceId)}/${encodeURIComponent(action.botId)}`,
    };
  }

  const local = withoutShadowedBots(localBots, cloud).find(
    (profile) => profile.id === action.botId && canOpenHardwareBotConversation(profile),
  );
  return local ? botOpenRoute(local) : null;
}

const DEFAULT_CANONICAL_CREATE_RETRY_DELAYS_MS = [150, 400, 900] as const;
const DEFAULT_CANONICAL_CREATE_ATTEMPT_TIMEOUT_MS = 8_000;

export class BotCanonicalSessionCreateTimeoutError extends Error {
  constructor() {
    super('Bot canonical Session creation timed out');
    this.name = 'BotCanonicalSessionCreateTimeoutError';
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new BotCanonicalSessionCreateTimeoutError()), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export function withBotCanonicalSessionReadTimeout<T>(
  read: () => Promise<T>,
  timeoutMs = DEFAULT_CANONICAL_CREATE_ATTEMPT_TIMEOUT_MS,
): Promise<T> {
  return withTimeout(read(), timeoutMs);
}

function sleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

/**
 * Bot creation can race the account-owned local DB during the first renderer
 * boot. Retry only those short-lived readiness failures, and bound every IPC
 * attempt so a cancelled page cannot leave its navigation gate locked forever.
 * The main-side CAS makes repeated null-expected creates idempotent.
 */
export function isRetryableBotCanonicalSessionCreateError(error: unknown): boolean {
  const ipcError = extractIpcError(error);
  const message = [
    ipcError?.message,
    error instanceof Error ? error.message : String(error),
  ]
    .filter(Boolean)
    .join(' ');
  return /DbClient not ready|Bot 数据服务尚未初始化|App session is switching|session is switching/i.test(
    message,
  );
}

export async function createBotCanonicalSessionWithRetry<T>(
  create: () => Promise<T>,
  options: {
    retryDelaysMs?: readonly number[];
    attemptTimeoutMs?: number;
    wait?: (delayMs: number) => Promise<void>;
  } = {},
): Promise<T> {
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_CANONICAL_CREATE_RETRY_DELAYS_MS;
  const attemptTimeoutMs = options.attemptTimeoutMs ?? DEFAULT_CANONICAL_CREATE_ATTEMPT_TIMEOUT_MS;
  const wait = options.wait ?? sleep;
  let lastError: unknown;

  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    try {
      return await withTimeout(create(), attemptTimeoutMs);
    } catch (error) {
      lastError = error;
      const retryable =
        error instanceof BotCanonicalSessionCreateTimeoutError ||
        isRetryableBotCanonicalSessionCreateError(error);
      if (!retryable || attempt === retryDelaysMs.length) throw error;
      await wait(retryDelaysMs[attempt]);
    }
  }

  throw lastError ?? new Error('Bot canonical Session creation failed');
}
