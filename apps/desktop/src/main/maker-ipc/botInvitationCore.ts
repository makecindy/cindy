import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import {
  activeOwnerScopeKey,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../appSessionState.js';
import { getDbClient } from '../localDb/client/current.js';
import { botProfiles, botProfileVersions, messages } from '../localDb/schema.js';
import { createLogger } from '../logger.js';
import { subscribeNewMakerDefaults } from '../maker-host/newMakerDefaultsCache.js';
import { resolveSystemLocale, type SupportedLocale } from '../../shared/locale.js';
import { isSyntheticUserMessageContent } from '../../shared/interruptedTurn.js';
import { type BotWelcomeContext } from '../../shared/botWelcomeContext.js';
import { botInvitationProgress, type BotInvitationProgress } from '../../shared/botInvitation.js';
import { botOpeningGreeting, type BotPackageOpening } from '../../shared/botMarket.js';
import { withStarterOptionList } from '../../shared/botStarterOptions.js';
import type { MessageWriteBody } from '../localDb/messageWrite.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { seedBotSkillIfMissing } from './botSkillStore.js';
import { ensureBotContentDirs, writeBotProfileFolder } from './botProfileFolder.js';
import {
  type BotInvitationDraft,
} from './botInvitationDraft.js';

export interface BotInvitationCallbacks {
  assertWritable?(): void;
  prepareProfile?(profile: { displayName: string; identitySource: string; config: Record<string, unknown> },
    assertWritable: () => void): Promise<void>;
  canStartWelcome?(config: Record<string, unknown>): Promise<boolean>;
  getUserName?(): string | null | undefined;
  createCanonicalSession(input: {
    botId: string;
    expectedCanonicalSessionId: string | null;
    expectedProfileVersion: number;
    config: Record<string, unknown>;
  }): Promise<{ canonicalSessionId: string } | null>;
  broadcastProfileChanged(payload: { botId: string; change: 'updated' }): void;
}

export interface BotInvitationPorts {
  translate(key: string, locale: SupportedLocale): string;
  prepareAvatar?(assertOwner: () => void): Promise<string | null>;
  finishAvatar?(id: string, prompt: string, assertOwner: () => void, db: DbClient['drizzle']): Promise<{ url: string; hash: string }>;
  insertOpening(client: DbClient, sessionId: string, body: MessageWriteBody, assertWritable: () => void): Promise<unknown>;
}

interface Invitation extends BotInvitationProgress {
  id: string;
  locale: string;
  avatarRequested: boolean;
  draft?: BotInvitationDraft;
  avatarInvocationId?: string;
  avatarPrompt?: string;
  welcomeContext?: BotWelcomeContext;
  welcomeClientId?: string;
  opening?: BotPackageOpening;
}

export interface BotInvitationRuntimeHooks {
  discardLegacyQueuedWelcome?(sessionId: string): Promise<boolean>;
}
let runtimeHooks: BotInvitationRuntimeHooks | undefined;
export function setBotInvitationRuntimeReady(hooks: BotInvitationRuntimeHooks | null): void {
  runtimeHooks = hooks ?? undefined;
  if (runtimeHooks) drainInvitations();
}

const log = createLogger('botInvitation');
interface InvitationTask {
  retry: boolean;
  isCurrent(): boolean;
  run(): Promise<void | 'waiting-for-model'>;
}
const pending = new Map<string, InvitationTask>();
const waitingForModel = new Map<string, InvitationTask>();
const waitingForPersistRetry = new Map<string, { task: InvitationTask; timer: ReturnType<typeof setTimeout> }>();
const running = new Map<string, InvitationTask>();
const MAX_RUNNING = 2;
const MAX_PERSIST_FAILURES = 3;
const PERSIST_BACKOFF_MS = [2_000, 10_000] as const;
interface PersistFailureState {
  count: number;
  nextRetryAt: number;
  retrying: boolean;
}
const persistFailuresByClient = new WeakMap<DbClient, Map<string, PersistFailureState>>();
let modelRetryTimer: ReturnType<typeof setTimeout> | undefined;
let unsubscribeDefaults: (() => void) | undefined;

function isAbortedInvitationError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message === 'INVITATION_OWNER_CHANGED' ||
      error.message === 'INVITATION_UNAVAILABLE' ||
      error.message === 'INVITATION_REPLACED')
  );
}

function cancelPersistRetry(key: string): void {
  const scheduled = waitingForPersistRetry.get(key);
  if (!scheduled) return;
  clearTimeout(scheduled.timer);
  waitingForPersistRetry.delete(key);
}

function schedulePersistRetry(key: string, task: InvitationTask, delayMs: number): void {
  cancelPersistRetry(key);
  const timer = setTimeout(() => {
    waitingForPersistRetry.delete(key);
    if (pending.has(key) || running.has(key) || !task.isCurrent()) return;
    pending.set(key, task);
    drainInvitations();
  }, delayMs);
  timer.unref();
  waitingForPersistRetry.set(key, { task, timer });
}

function clearPersistFailure(client: DbClient, key: string): void {
  cancelPersistRetry(key);
  persistFailuresByClient.get(client)?.delete(key);
}

function isPersistFailurePaused(state: PersistFailureState | undefined): boolean {
  return Boolean(state && state.count >= MAX_PERSIST_FAILURES && !state.retrying);
}

export function isBotInvitationPersistencePaused(
  botId: string,
  client?: DbClient,
  owner = activeOwnerScopeKey(),
): boolean {
  let resolvedClient = client;
  if (!resolvedClient) {
    try {
      resolvedClient = getDbClient();
    } catch {
      return false;
    }
  }
  return isPersistFailurePaused(persistFailuresByClient.get(resolvedClient)?.get(`${owner}:${botId}`));
}

export function projectBotInvitationProgress(
  botId: string,
  invitation: BotInvitationProgress | undefined,
  client?: DbClient,
  owner?: string,
): BotInvitationProgress | undefined {
  if (!invitation || invitation.stage === 'ready' || invitation.stage === 'failed') {
    return invitation;
  }
  if (!isBotInvitationPersistencePaused(botId, client, owner)) {
    return invitation;
  }
  return { ...invitation, stage: 'failed' };
}

function recordPersistFailure(
  client: DbClient,
  key: string,
): { state: PersistFailureState; delayMs: number; becamePaused: boolean } {
  let map = persistFailuresByClient.get(client);
  if (!map) {
    map = new Map();
    persistFailuresByClient.set(client, map);
  }
  const previous = map.get(key);
  const wasPaused = isPersistFailurePaused(previous);
  const count = Math.min((previous?.count ?? 0) + 1, MAX_PERSIST_FAILURES);
  const delayMs = count >= MAX_PERSIST_FAILURES
    ? Number.POSITIVE_INFINITY
    : PERSIST_BACKOFF_MS[Math.min(count - 1, PERSIST_BACKOFF_MS.length - 1)]!;
  const next: PersistFailureState = {
    count,
    nextRetryAt: Number.isFinite(delayMs) ? Date.now() + delayMs : Number.POSITIVE_INFINITY,
    retrying: false,
  };
  map.set(key, next);
  return { state: next, delayMs, becamePaused: !wasPaused && isPersistFailurePaused(next) };
}

const CJK_SPACED_LOCALES = new Set<SupportedLocale>([
  'zh-CN',
  'zh-TW',
  'zh-Hans-x-lzh',
  'zh-Hant-x-lzh',
]);
const HAN_CHAR = /\p{Script=Han}/u;
const ASCII_ALNUM = /[A-Za-z0-9]/;

function sanitizeGreetingName(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

export function buildStaticBotGreeting(input: {
  botName: string;
  userName?: string | null;
  locale?: string | null;
}, translate: BotInvitationPorts['translate']): string {
  const locale = resolveSystemLocale(input.locale);
  const name = sanitizeGreetingName(input.botName) || 'Cindy';
  const userName = sanitizeGreetingName(input.userName);
  const template = translate(userName ? 'bots.welcome.withUser' : 'bots.welcome.generic', locale);
  const spaceCjkLatin = CJK_SPACED_LOCALES.has(locale);
  const vars: Record<string, string> = { name, userName };
  return template.replace(
    /\{\{(name|userName)\}\}/g,
    (match, key: string, offset: number, source: string) => {
      const value = vars[key] ?? '';
      if (!spaceCjkLatin || !value) return value;
      const prev = offset > 0 ? source[offset - 1]! : '';
      const next = source[offset + match.length] ?? '';
      const lead = prev && HAN_CHAR.test(prev) && ASCII_ALNUM.test(value[0]!) ? ' ' : '';
      const trail =
        next && HAN_CHAR.test(next) && ASCII_ALNUM.test(value[value.length - 1]!) ? ' ' : '';
      return `${lead}${value}${trail}`;
    },
  );
}

function wakeModelWaiters(): void {
  clearTimeout(modelRetryTimer);
  modelRetryTimer = undefined;
  unsubscribeDefaults?.();
  unsubscribeDefaults = undefined;
  for (const [key, task] of waitingForModel) pending.set(key, task);
  waitingForModel.clear();
  drainInvitations();
}

function retainModelWaiter(key: string, task: InvitationTask): void {
  waitingForModel.set(key, task);
  unsubscribeDefaults ??= subscribeNewMakerDefaults(wakeModelWaiters);
  modelRetryTimer ??= setTimeout(wakeModelWaiters, 5000);
  modelRetryTimer.unref();
}

export function queueBotInvitation(
  botId: string,
  callbacks: BotInvitationCallbacks,
  retry: boolean,
  ports: BotInvitationPorts,
): void {
  if (isAppSessionBoundaryPending()) return;
  const owner = activeOwnerScopeKey();
  const userDataDir = ownerScopedUserDataPath();
  const client = getDbClient();
  const key = `${owner}:${botId}`;
  const existing = pending.get(key) ?? running.get(key) ?? waitingForModel.get(key);
  if (existing?.isCurrent()) {
    if (retry) existing.retry = true;
    return;
  }
  const assertOwner = () => {
    if (
      isAppSessionBoundaryPending() ||
      activeOwnerScopeKey() !== owner ||
      getDbClient() !== client
    )
      throw new Error('INVITATION_OWNER_CHANGED');
    try {
      callbacks.assertWritable?.();
    } catch {
      throw new Error('INVITATION_OWNER_CHANGED');
    }
  };
  let profilePrepared = false;
  const task: InvitationTask = { retry: retry || existing?.retry === true, run,
    isCurrent() {
      try { assertOwner(); return true; } catch { return false; }
    },
  };
  const failureState = persistFailuresByClient.get(client)?.get(key);
  if (!retry && failureState) {
    if (failureState.count >= MAX_PERSIST_FAILURES) {
      return;
    }
    const remainingMs = failureState.nextRetryAt - Date.now();
    if (remainingMs > 0) {
      const scheduled = waitingForPersistRetry.get(key);
      if ((!scheduled || !scheduled.task.isCurrent()) && task.isCurrent()) {
        schedulePersistRetry(key, task, remainingMs);
      }
      return;
    }
  }
  cancelPersistRetry(key);
  if (retry && failureState) {
    failureState.retrying = true;
  }
  waitingForModel.delete(key);
  pending.set(key, task);
  drainInvitations();

  async function run(): Promise<void | 'waiting-for-model'> {
    const db = client.drizzle;
    const load = async () => {
      assertOwner();
      const [profile] = await db
        .select()
        .from(botProfiles)
        .where(eq(botProfiles.id, botId))
        .limit(1);
      if (!profile || profile.status === 'archived' || profile.status === 'deleting')
        throw new Error('INVITATION_UNAVAILABLE');
      const [version] = await db
        .select()
        .from(botProfileVersions)
        .where(
          and(
            eq(botProfileVersions.botId, botId),
            eq(botProfileVersions.version, profile.currentVersion),
          ),
        )
        .limit(1);
      assertOwner();
      if (!version) throw new Error('INVITATION_UNAVAILABLE');
      const config = JSON.parse(version.capabilitiesJson) as Record<string, unknown>;
      const invitation = botInvitationProgress(config.invitation)
        ? (config.invitation as Invitation)
        : undefined;
      return { profile, version, config, invitation };
    };
    const recordAndNotifyPersistFailure = () => {
      const { state, delayMs, becamePaused } = recordPersistFailure(client, key);
      if (Number.isFinite(delayMs)) {
        if (task.isCurrent()) schedulePersistRetry(key, task, delayMs);
      } else {
        cancelPersistRetry(key);
      }
      if (becamePaused) {
        try {
          assertOwner();
          callbacks.broadcastProfileChanged({ botId, change: 'updated' });
        } catch {
          clearPersistFailure(client, key);
        }
      }
      return state;
    };
    let first: Awaited<ReturnType<typeof load>>;
    try {
      first = await load();
    } catch (error) {
      if (isAbortedInvitationError(error) || !task.isCurrent()) {
        clearPersistFailure(client, key);
        return;
      }
      const failure = recordAndNotifyPersistFailure();
      log.warn('companion preparation paused', {
        botId,
        error: error instanceof Error ? error.name : typeof error,
        attempt: failure.count,
        paused: failure.count >= MAX_PERSIST_FAILURES,
      });
      return;
    }
    if (
      !first.invitation ||
      (first.invitation.stage === 'ready' && !(task.retry && first.invitation.avatarSkipped)) ||
      (first.invitation.stage === 'failed' && !task.retry)
    ) {
      clearPersistFailure(client, key);
      return;
    }
    const portraitOnly =
      first.invitation.stage === 'ready' ||
      (first.invitation.stage === 'avatar' && Boolean(first.profile.canonicalSessionId));
    const invitationId = first.invitation.id;
    const noPersistError = Symbol('no-persist-error');
    let lastPersistError: unknown = noPersistError;
    const save = async (
      patch: Partial<Invitation>,
      identitySource?: string,
      avatar?: { url: string; hash: string },
    ) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const current = await load();
        if (current.invitation?.id !== invitationId) throw new Error('INVITATION_REPLACED');
        const config = { ...current.config, invitation: { ...current.invitation, ...patch } };
        assertOwner();
        try {
          await client.tx('bots.updateProfile', {
            id: botId,
            expectedCurrentVersion: current.profile.currentVersion,
            identitySource: identitySource ?? current.version.identitySource,
            capabilitiesJson: JSON.stringify(config),
            profileContentChanged: true,
            now: Date.now(),
            ...(avatar && current.profile.avatar === first.profile.avatar
              ? {
                  avatar: avatar.url,
                  botAvatarRef: { id: randomUUID(), hash: avatar.hash, createdAt: Date.now() },
                }
              : {}),
          }, undefined, assertOwner);
          assertOwner();
          clearPersistFailure(client, key);
          callbacks.broadcastProfileChanged({ botId, change: 'updated' });
          return;
        } catch (error) {
          const isPreconditionFailed = (error as { code?: string }).code === 'PRECONDITION_FAILED';
          if (attempt === 2 || !isPreconditionFailed) {
            if (!isPreconditionFailed && !isAbortedInvitationError(error)) {
              lastPersistError = error;
            }
            throw error;
          }
        }
      }
    };
    try {
      if (!profilePrepared && callbacks.prepareProfile) {
        assertOwner();
        await callbacks.prepareProfile({ displayName: first.profile.displayName, identitySource: first.version.identitySource,
          config: first.config }, assertOwner);
        assertOwner();
        profilePrepared = true;
      }
      let state = first.invitation;
      if (portraitOnly) {
        await save({ stage: 'avatar' });
        state = (await load()).invitation!;
      }
      if (state.stage === 'failed') {
        await save({ stage: 'skills' });
        state = (await load()).invitation!;
      }
      const draft = state.draft;
      if (state.stage === 'profile') await save({ stage: 'skills' });
      const identity = draft
        ? `${draft.background}\n\n${draft.conversationStyle}`
        : first.version.identitySource;
      state = (await load()).invitation!;
      if (state.stage === 'skills') {
        assertOwner();
        await ensureBotContentDirs(userDataDir, botId);
        assertOwner();
        if (draft)
          for (const skill of draft.skills) {
            assertOwner();
            await seedBotSkillIfMissing(userDataDir, botId, skill, assertOwner);
          }
        assertOwner();
        if (!callbacks.prepareProfile || draft) {
          await writeBotProfileFolder(userDataDir, botId, { identitySource: identity }, assertOwner);
        }
        assertOwner();
        await save({ stage: 'avatar' }, identity);
      }
      state = (await load()).invitation!;
      if (state.stage === 'avatar') {
        let skipped = false;
        const avatarPrompt = draft?.avatarPrompt ?? state.avatarPrompt;
        if (state.avatarRequested && avatarPrompt && ports.prepareAvatar && ports.finishAvatar) {
          try {
            let invocationId = state.avatarInvocationId;
            if (!invocationId) {
              invocationId = (await ports.prepareAvatar(assertOwner)) ?? undefined;
              if (invocationId) await save({ avatarInvocationId: invocationId });
            }
            if (invocationId) {
              const avatar = await ports.finishAvatar(
                invocationId,
                avatarPrompt,
                assertOwner,
                db,
              );
              assertOwner();
              await save({}, undefined, avatar);
            } else skipped = true;
          } catch {
            assertOwner();
            skipped = true;
          }
        }
        await save({ stage: portraitOnly ? 'ready' : 'welcome', avatarSkipped: skipped });
      }
      if (portraitOnly) return;
      const current = await load();
      let canonical: Awaited<ReturnType<BotInvitationCallbacks['createCanonicalSession']>>;
      try {
        if (callbacks.canStartWelcome && !(await callbacks.canStartWelcome(current.config))) {
          assertOwner();
          return 'waiting-for-model';
        }
        assertOwner();
        canonical = await callbacks.createCanonicalSession({
          botId,
          expectedCanonicalSessionId: current.profile.canonicalSessionId,
          expectedProfileVersion: current.profile.currentVersion,
          config: current.config,
        });
      } catch (error) {
        assertOwner();
        if ((error as { code?: string }).code === 'MODEL_VISIBILITY_NOT_READY')
          return 'waiting-for-model';
        throw error;
      }
      assertOwner();
      if (!canonical) return 'waiting-for-model';
      const sessionId = canonical.canonicalSessionId;
      if ((current.invitation?.welcomeClientId || current.profile.canonicalSessionId) && runtimeHooks?.discardLegacyQueuedWelcome) {
        const cleared = await runtimeHooks.discardLegacyQueuedWelcome(sessionId);
        assertOwner();
        if (!cleared && current.invitation?.welcomeClientId) {
          const count = (openingWriteFailures.get(invitationId) ?? 0) + 1;
          if (count >= OPENING_WRITE_ATTEMPTS) {
            openingWriteFailures.delete(invitationId);
            throw new Error('INVITATION_LEGACY_QUEUE_UNAVAILABLE');
          }
          openingWriteFailures.set(invitationId, count);
          log.warn('legacy queued welcome not cleared; retrying', { botId, count });
          return 'waiting-for-model';
        }
      }
      const userHasSpoken = async () => {
        const rows = await db
          .select({ content: messages.content })
          .from(messages)
          .where(and(eq(messages.sessionId, sessionId), eq(messages.role, 'user')));
        return rows.some(row => !isSyntheticUserMessageContent(row.content));
      };
      if (!(await userHasSpoken())) {
        assertOwner();
        const opening = current.invitation?.opening;
        const options = opening?.starterOptions ?? [];
        const text = opening
          ? withStarterOptionList(botOpeningGreeting(opening.welcome), options)
          : buildStaticBotGreeting({
              botName: current.profile.displayName,
              userName: callbacks.getUserName?.(),
              locale: current.invitation?.locale,
            }, ports.translate);
        try {
          await ports.insertOpening(
            client,
            sessionId,
            {
              clientId: `bot-opening:${invitationId}`,
              role: 'assistant',
              content: text,
              agentKind: null,
              agentMeta: {
                botOpening: { botId, invitationId, text },
                ...(options.length ? { botStarterOptions: options } : {}),
              },
            },
            assertOwner,
          );
        } catch (error) {
          assertOwner();
          if ((error as { code?: string }).code !== 'MESSAGE_USER_ALREADY_SPOKE') {
            const count = (openingWriteFailures.get(invitationId) ?? 0) + 1;
            if (count >= OPENING_WRITE_ATTEMPTS) {
              openingWriteFailures.delete(invitationId);
              throw error;
            }
            openingWriteFailures.set(invitationId, count);
            log.warn('opening message not stored; retrying', {
              botId,
              count,
              errorName: error instanceof Error ? error.name : typeof error,
            });
            return 'waiting-for-model';
          }
        }
      }
      openingWriteFailures.delete(invitationId);
      assertOwner();
      await save({
        stage: 'ready',
        draft: undefined,
        welcomeContext: undefined,
        welcomeClientId: undefined,
        opening: undefined,
      });
    } catch (error) {
      openingWriteFailures.delete(invitationId);
      if (isAbortedInvitationError(error) || !task.isCurrent()) {
        clearPersistFailure(client, key);
        return;
      }
      if (error === lastPersistError) {
        const failure = recordAndNotifyPersistFailure();
        log.warn('companion preparation paused', {
          botId,
          error: error instanceof Error ? error.name : typeof error,
          attempt: failure.count,
          paused: failure.count >= MAX_PERSIST_FAILURES,
        });
        return;
      }
      log.warn('companion preparation paused', {
        botId,
        error: error instanceof Error ? error.name : typeof error,
      });
      try {
        await save({ stage: 'failed' });
      } catch (saveError) {
        if (isAbortedInvitationError(saveError) || !task.isCurrent()) {
          clearPersistFailure(client, key);
        } else {
          recordAndNotifyPersistFailure();
        }
      }
    }
  }
}

const OPENING_WRITE_ATTEMPTS = 3;
const openingWriteFailures = new Map<string, number>();

function drainInvitations(): void {
  if (!runtimeHooks) return;
  while (running.size < MAX_RUNNING && pending.size) {
    const next = [...pending].find(([key]) => !running.has(key));
    if (!next) return;
    const [key, task] = next;
    pending.delete(key);
    running.set(key, task);
    let waiting = false;
    void task.run()
      .then(outcome => {
        waiting = outcome === 'waiting-for-model';
      })
      .catch(() => undefined)
      .finally(() => {
        running.delete(key);
        if (waiting && !pending.has(key) && task.isCurrent()) retainModelWaiter(key, task);
        drainInvitations();
      });
  }
}
