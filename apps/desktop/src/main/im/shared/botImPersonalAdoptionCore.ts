import type { IMHost } from '@cindy/im';
import { createLogger } from '../../logger.js';
import { runOutsideDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { runOutsideTaskActionContext } from '../../maker-ipc/taskActionAuthorization.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { isPersonalChannel, type PersonalChannel } from './personalChannelStore.js';
import type { BotImConnectionAddOptions } from './botImConnectionAddCore.js';
import {
  BOT_IM_CHANNELS,
  type BotImAdoptablePersonalBotsPayload,
  type BotImAdoptPersonalBotInput,
  type BotImChannel,
  type BotImConnectionAddInput,
  type BotImConnectionAddResult,
  type BotImFeishuService,
} from '../../../shared/botImConnection.js';
import { isBotImChannel } from './botImConnectionStore.js';

const log = createLogger('im:bot-adopt');

export interface PersonalBotTransport {
  identity(): string | null;
  isBusy?(): boolean;
  stop(): Promise<void>;
  start(): Promise<void>;
  clear(): Promise<void>;
}

export interface BotImPersonalAdoptionDeps {
  isReady(): boolean;
  personal: Partial<Record<BotImChannel, PersonalBotTransport>>;
  telegramGroupActivation(): Record<string, 'always' | 'mention'> | undefined;
  onPersonalChannelCleared?: (channel: PersonalChannel) => void | Promise<void>;
}

const PERSONAL_KEYS = {
  telegram: { token: 'telegram-bot-token', owner: 'telegram-owner-user-id' },
  feishu: {
    appId: 'feishu_bot_app_id',
    appSecret: 'feishu_bot_app_secret',
    service: 'feishu_bot_service',
    owner: 'feishu_bot_owner_open_id',
  },
  wecom: { botId: 'wecom-bot-id', secret: 'wecom-bot-secret', owner: 'wecom-owner-user-id' },
  dingtalk: {
    appKey: 'dingtalk-bot-app-key',
    appSecret: 'dingtalk-bot-app-secret',
    owner: 'dingtalk-bot-owner-user-id',
  },
  discord: { token: 'discord-bot-token', owner: 'discord-owner-user-id' },
} as const;

const KEPT_PREFERENCE_KEYS = new Set(['feishu_bot_lifecycle_announcement', 'discord-bot-lifecycle-announcement']);

type Check = () => void;

export interface PersonalAdoptionPorts {
  secrets: IMHost['secrets'];
  keys: Record<BotImChannel, readonly string[]>;
  assertWritable(channel: BotImChannel): void;
  activeOwnerScopeKey(): string;
  isAppSessionBoundaryPending(): boolean;
  findBotImConnectionByIdentity(channel: BotImChannel, value: string): unknown;
  assertBotImConnectionAddable(input: BotImConnectionAddInput, options: { adoptingSettingsBot: true }): Promise<void>;
  addBotImConnection(input: BotImConnectionAddInput, options: BotImConnectionAddOptions): Promise<BotImConnectionAddResult>;
  removeBotImConnection(id: string): Promise<unknown>;
  clearPersonalChannelChoice(channel: PersonalChannel): boolean;
}

let inFlight = false;

export type PersonalReplyPorts = Pick<PersonalAdoptionPorts, 'secrets' | 'assertWritable' | 'activeOwnerScopeKey' |
  'isAppSessionBoundaryPending' | 'findBotImConnectionByIdentity'>;

function personalCredentials(ownerScopedImSecrets: IMHost['secrets']) {
  function read(key: string): string {
    return ownerScopedImSecrets.read(key)?.trim() ?? '';
  }

  interface PersonalCredentials {
    input: BotImConnectionAddInput;
    carriedOwner: string;
    identityValue: string;
    service?: BotImFeishuService;
  }

  function readPersonalCredentials(channel: BotImChannel, botId: string): PersonalCredentials | null {
    switch (channel) {
      case 'imessage': return null;
      case 'telegram': {
        const token = read(PERSONAL_KEYS.telegram.token);
        const ownerUserId = read(PERSONAL_KEYS.telegram.owner);
        if (!token || !ownerUserId) return null;
        return { input: { botId, channel, token, ownerUserId }, carriedOwner: '', identityValue: token };
      }
      case 'feishu': {
        const appId = read(PERSONAL_KEYS.feishu.appId);
        const appSecret = read(PERSONAL_KEYS.feishu.appSecret);
        if (!appId || !appSecret) return null;
        const service: BotImFeishuService = read(PERSONAL_KEYS.feishu.service) === 'lark' ? 'lark' : 'feishu';
        return {
          input: { botId, channel, appId, appSecret, service },
          carriedOwner: read(PERSONAL_KEYS.feishu.owner),
          identityValue: appId,
          service,
        };
      }
      case 'wecom': {
        const wecomBotId = read(PERSONAL_KEYS.wecom.botId);
        const secret = read(PERSONAL_KEYS.wecom.secret);
        if (!wecomBotId || !secret) return null;
        return {
          input: { botId, channel, wecomBotId, secret },
          carriedOwner: read(PERSONAL_KEYS.wecom.owner),
          identityValue: wecomBotId,
        };
      }
      case 'dingtalk': {
        const appKey = read(PERSONAL_KEYS.dingtalk.appKey);
        const appSecret = read(PERSONAL_KEYS.dingtalk.appSecret);
        if (!appKey || !appSecret) return null;
        return {
          input: { botId, channel, appKey, appSecret },
          carriedOwner: read(PERSONAL_KEYS.dingtalk.owner),
          identityValue: appKey,
        };
      }
      case 'discord': {
        const token = read(PERSONAL_KEYS.discord.token);
        const ownerUserId = read(PERSONAL_KEYS.discord.owner);
        if (!token || !ownerUserId) return null;
        return { input: { botId, channel, token, ownerUserId }, carriedOwner: '', identityValue: token };
      }
    }
  }

  return readPersonalCredentials;
}

export type PersonalReplyTransports = Pick<BotImPersonalAdoptionDeps, 'personal' | 'isReady'>;

export function createPersonalReplyTarget(ports: PersonalReplyPorts, transports: () => PersonalReplyTransports | null) {
  const { assertWritable, activeOwnerScopeKey, isAppSessionBoundaryPending, findBotImConnectionByIdentity } = ports;
  const readPersonalCredentials = personalCredentials(ports.secrets);
  async function switchPersonalBotReplyTarget(
    channel: BotImChannel,
    apply: () => void,
    options?: { allowWhileBusy?: boolean; assertCurrent?: Check; assertCommittedOwner?: Check },
  ): Promise<void> {
    assertWritable(channel);
    const current = transports();
    if (!current?.isReady()) throwIpcError('PRECONDITION_FAILED', 'IM_NOT_READY');
    if (inFlight) throwIpcError('PRECONDITION_FAILED', 'ADOPT_IN_PROGRESS');
    const credentials = readPersonalCredentials(channel, '');
    if (options?.assertCurrent && credentials && findBotImConnectionByIdentity(channel, credentials.identityValue))
      throwIpcError('PRECONDITION_FAILED', 'PERSONAL_BOT_ALREADY_ADOPTED');
    const personal = credentials ? current.personal[channel] : undefined;
    const ownerKey = activeOwnerScopeKey();
    const sameOwner = () => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === ownerKey;
    const assertOwner = () => {
      options?.assertCurrent?.();
      if (!sameOwner()) throwIpcError('PRECONDITION_FAILED', 'OWNER_SCOPE_CHANGED');
    };
    assertOwner();
    if (!options?.allowWhileBusy && personal?.isBusy?.()) {
      throwIpcError('PRECONDITION_FAILED', 'PERSONAL_BOT_BUSY');
    }
    inFlight = true;
    try {
      options?.assertCurrent?.();
      if (personal) await personal.stop();
      try {
        assertOwner();
        apply();
      } finally {
        if (personal && sameOwner()) {
          try {
            options?.assertCurrent?.();
            await runOutsideTaskActionContext(() =>
              runOutsideDeviceLinkInvokeContext(() => personal.start()));
          } catch (err) {
            log.warn(`restart personal ${channel} bot after reply target switch failed: ${String(err)}`);
          }
        }
      }
      options?.assertCommittedOwner?.();
    } finally {
      inFlight = false;
    }
  }

  return switchPersonalBotReplyTarget;
}

export function createPersonalAdoption(ports: PersonalAdoptionPorts) {
  const { secrets: ownerScopedImSecrets, keys: SECRET_KEYS_BY_CHANNEL, assertWritable,
    activeOwnerScopeKey, isAppSessionBoundaryPending, findBotImConnectionByIdentity,
    assertBotImConnectionAddable, addBotImConnection, removeBotImConnection, clearPersonalChannelChoice } = ports;
  let deps: BotImPersonalAdoptionDeps | null = null;

  function configureBotImPersonalAdoption(next: BotImPersonalAdoptionDeps): void {
    deps = next;
  }

  const readPersonalCredentials = personalCredentials(ownerScopedImSecrets);
  const switchPersonalBotReplyTarget = createPersonalReplyTarget(ports, () => deps);

  function listAdoptablePersonalBots(): BotImAdoptablePersonalBotsPayload {
    if (!deps?.isReady() || !ownerScopedImSecrets.isAvailable()) return { bots: [] };
    const bots: BotImAdoptablePersonalBotsPayload['bots'] = [];
    for (const channel of BOT_IM_CHANNELS) {
      const credentials = readPersonalCredentials(channel, '');
      if (!credentials) continue;
      if (findBotImConnectionByIdentity(channel, credentials.identityValue)) continue;
      let identity: string | null = null;
      try {
        identity = deps.personal[channel]?.identity() ?? null;
      } catch {
        identity = null;
      }
      bots.push({ channel, identity, ...(credentials.service ? { service: credentials.service } : {}) });
    }
    return { bots };
  }

  function snapshotPersonalSecrets(channel: BotImChannel): Map<string, string | null> {
    return new Map(SECRET_KEYS_BY_CHANNEL[channel].map((key) => [key, ownerScopedImSecrets.read(key)]));
  }

  function restorePersonalSecrets(snapshot: Map<string, string | null>, check: Check): void {
    const { token, owner } = PERSONAL_KEYS.discord;
    const discordToken = snapshot.get(token);
    if (discordToken && ownerScopedImSecrets.prepareDiscordBinding) {
      const receiver = snapshot.get(owner) ?? '';
      const current = ownerScopedImSecrets.readDiscordBinding?.('');
      if (current?.token !== discordToken || (current.ownerUserId ?? '') !== receiver) {
        const commit = ownerScopedImSecrets.prepareDiscordBinding('', discordToken, receiver);
        if (!commit?.(check)) log.warn('restore personal Discord binding failed');
      }
      snapshot.delete(token);
      snapshot.delete(owner);
    }
    for (const [key, value] of snapshot) {
      check();
      if (value === null) ownerScopedImSecrets.remove(key);
      else if (!ownerScopedImSecrets.write(key, value)) log.warn(`restore personal bot key ${key} failed`);
    }
  }

  function purgePersonalSecrets(channel: BotImChannel, check: Check): void {
    for (const key of SECRET_KEYS_BY_CHANNEL[channel]) {
      check();
      if (!KEPT_PREFERENCE_KEYS.has(key)) ownerScopedImSecrets.remove(key);
    }
  }

  function carriedGroupActivation(channel: BotImChannel): Record<string, 'always'> | undefined {
    if (channel !== 'telegram') return undefined;
    const raw = deps?.telegramGroupActivation() ?? {};
    const always = Object.fromEntries(
      Object.entries(raw).filter(([chatId, mode]) => mode === 'always' && /^-?\d{1,32}$/.test(chatId)),
    ) as Record<string, 'always'>;
    return Object.keys(always).length > 0 ? always : undefined;
  }

  async function adoptPersonalBot(
    input: BotImAdoptPersonalBotInput,
    assertCurrent: () => void = () => {},
    assertCommittedOwner?: () => void,
  ): Promise<BotImConnectionAddResult> {
    assertWritable(input.channel);
    const current = deps;
    if (!current?.isReady()) throwIpcError('PRECONDITION_FAILED', 'IM_NOT_READY');
    if (!ownerScopedImSecrets.isAvailable()) throwIpcError('PRECONDITION_FAILED', 'SECRET_STORAGE_UNAVAILABLE');
    if (inFlight) throwIpcError('PRECONDITION_FAILED', 'ADOPT_IN_PROGRESS');
    const credentials = readPersonalCredentials(input.channel, input.botId);
    if (!credentials) throwIpcError('PRECONDITION_FAILED', 'PERSONAL_BOT_NOT_CONFIGURED');
    const ownerKey = activeOwnerScopeKey();
    const sameOwner = () => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === ownerKey;
    const assertLease = () => {
      assertWritable(input.channel);
      assertCurrent();
      if (!sameOwner()) throwIpcError('PRECONDITION_FAILED', 'OWNER_SCOPE_CHANGED');
    };
    const leaseHeld = () => {
      try { assertLease(); return true; } catch { return false; }
    };
    inFlight = true;
    try {
      assertLease();
      await assertBotImConnectionAddable(credentials.input, { adoptingSettingsBot: true });
      assertLease();
      const snapshot = snapshotPersonalSecrets(input.channel);
      const personal = current.personal[input.channel];
      if (!personal) throwIpcError('PRECONDITION_FAILED', 'PERSONAL_BOT_NOT_CONFIGURED');
      assertLease();
      await personal.stop();
      assertLease();
      let result: BotImConnectionAddResult;
      try {
        result = await addBotImConnection(credentials.input, {
          shouldProceed: leaseHeld,
          ...(assertCommittedOwner ? { assertCurrent: assertLease, canRollback: leaseHeld } : {}),
          adoptingSettingsBot: true,
          ...(credentials.carriedOwner ? { ownerUserId: credentials.carriedOwner } : {}),
          ...(carriedGroupActivation(input.channel) ? { groupActivation: carriedGroupActivation(input.channel) } : {}),
        });
      } catch (err) {
        if (!sameOwner()) {
          log.warn(`personal ${input.channel} bot adoption failed after the account changed; personal bot left untouched`);
          throw err;
        }
        if (!leaseHeld()) {
          log.warn(`personal ${input.channel} bot adoption failed after the write lease moved; personal bot left stopped`);
          throw err;
        }
        if (assertCommittedOwner && findBotImConnectionByIdentity(input.channel, credentials.identityValue)) throw err;
        restorePersonalSecrets(snapshot, assertLease);
        assertLease();
        try {
          await runOutsideTaskActionContext(() =>
            runOutsideDeviceLinkInvokeContext(() => personal.start()));
        } catch (restartErr) {
          log.warn(`personal ${input.channel} bot restart after failed adoption failed: ${String(restartErr)}`);
        }
        log.info(`personal ${input.channel} bot adoption failed, personal bot restored`);
        throw err;
      }
      if (!sameOwner()) {
        log.warn(
          `personal ${input.channel} bot moved to connection ${result.connection.id} but the account changed; personal bot left untouched`,
        );
        throwIpcError('PRECONDITION_FAILED', 'OWNER_SCOPE_CHANGED');
      }
      const canCleanUp = () => {
        assertCommittedOwner?.();
        try { assertLease(); return true; } catch (error) {
          if (!assertCommittedOwner) throw error;
          return false;
        }
      };
      try {
        if (!canCleanUp()) return result;
      } catch (error) {
        if (assertCommittedOwner) throw error;
        await removeBotImConnection(result.connection.id).catch((err: unknown) => {
          log.warn(`withdraw connection ${result.connection.id} after a lost write lease failed: ${String(err)}`);
        });
        throw error;
      }
      try { purgePersonalSecrets(input.channel, assertLease); }
      catch (error) { if (!canCleanUp()) return result; throw error; }
      if (!canCleanUp()) return result;
      if (isPersonalChannel(input.channel)) {
        try {
          if (clearPersonalChannelChoice(input.channel) && canCleanUp()) {
            await current.onPersonalChannelCleared?.(input.channel);
          }
        } catch (err) {
          log.warn(`clear personal channel state after adoption failed: ${String(err)}`);
        }
      }
      if (!sameOwner()) throwIpcError('PRECONDITION_FAILED', 'OWNER_SCOPE_CHANGED');
      if (!canCleanUp()) return result;
      try {
        await personal.clear();
      } catch (err) {
        log.warn(`personal ${input.channel} bot clear after adoption failed: ${String(err)}`);
      }
      assertCommittedOwner?.();
      log.info(
        `personal ${input.channel} bot moved to connection ${result.connection.id} for bot=...${input.botId.slice(-8)}`,
      );
      return result;
    } finally {
      inFlight = false;
    }
  }

  function readAdoptInput(payload: unknown): BotImAdoptPersonalBotInput {
    const p = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
    if (typeof p.botId !== 'string' || !p.botId.trim() || p.botId.length > 200) {
      throwIpcError('INVALID_PARAMS', 'botId is required');
    }
    if (!isBotImChannel(p.channel)) throwIpcError('INVALID_PARAMS', 'channel is invalid');
    return { botId: p.botId.trim(), channel: p.channel };
  }

  return {
    configureBotImPersonalAdoption, listAdoptablePersonalBots, switchPersonalBotReplyTarget, adoptPersonalBot, readAdoptInput,
    reset() { deps = null; inFlight = false; },
  };
}
