import { extractIpcError } from '@/utils/ipcError';
import type { BotProfile } from './botStore';
import { canonicalBotSession } from './botSessionOwners';

export const BOT_DIRECT_ENTRY_STATE = { botDirectEntry: true } as const;

export function isBotDirectEntryState(state: unknown): boolean {
  return !!state && typeof state === 'object' && (state as { botDirectEntry?: unknown }).botDirectEntry === true;
}

export function botOpenRoute(bot: BotProfile): { to: string; state?: typeof BOT_DIRECT_ENTRY_STATE } {
  const botRoute = `/bots/${encodeURIComponent(bot.id)}`;
  const main = canonicalBotSession(bot);
  const invitationPending = !!bot.invitation && bot.invitation.stage !== 'ready' && !bot.canonicalSessionId;
  if (bot.status !== 'active' || invitationPending || !main || main.status !== 'active') return { to: botRoute };
  return { to: `${botRoute}/session/${encodeURIComponent(main.id)}`, state: BOT_DIRECT_ENTRY_STATE };
}

export function companionShortcutRoute(bots: readonly BotProfile[], botId: string) {
  const bot = bots.find(profile => profile.id === botId);
  if (!bot) return null;
  const route = botOpenRoute(bot);
  return route.state ? { to: route.to, state: { ...route.state, companionShortcut: true } } : null;
}

export function botEntryTarget(bots: readonly BotProfile[], lastBotId?: string): BotProfile | null {
  const available = bots.filter(bot => bot.status !== 'archived' && bot.status !== 'deleting');
  const remembered = available.find(bot => bot.id === lastBotId);
  if (remembered) return remembered;
  const byCreation = [...available].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  return byCreation.find(bot => bot.templateId === 'cindy')
    ?? byCreation[0]
    ?? null;
}

export function shouldDeferCanonicalBotSessionNavigation(input: {
  settingsOpen: boolean;
  addRequested: boolean;
}): boolean {
  return input.settingsOpen || input.addRequested;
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
