import type { SupportedLocale } from '../../shared/locale.js';
import { teammateGroupActivity } from '@cindy/maker-shared/teammate-status';
/**
 * Bot group chat for controllers (phones) through the Remote Resource protocol
 * (docs/product-rules/bot-group-chat.md §8, docs/dev-rules/remote-and-mobile-adaptation.md).
 *
 * The host keeps every rule: this module only projects groups and forwards actions to
 * the same group service the local window uses. Host paths never leave the computer, and a
 * group is shown only while every member is a remotely visible teammate.
 */

import path from 'node:path';
import { chatGroupFailure } from './chatServerErrors.js';

import type {
  RemoteActionInvokeResponse,
  RemoteCollectionItem,
  RemoteLocalizedText,
  RemoteResource,
  RemoteResourceRef,
} from '@cindy/device-link';

import {
  type RemoteResourceProvider,
  type RemoteResourceHostContext,
  RemoteResourceRegistryError,
} from '../device-link/remoteResourceRegistry.js';
import {
  BOT_REMOTE_RESOURCE_KIND,
  TEAMMATES_REMOTE_COLLECTION_ID,
} from '../localDb/ipc/botRemoteResourceProjection.js';
import {
  BOT_GROUP_CHAT_PRIMITIVE,
  BOT_GROUP_READ_ONLY_PRIMITIVE,
  BOT_GROUP_EXECUTION_PRIMITIVE,
  BOT_GROUP_MEMBER_LINK_REL,
  BOT_GROUP_REMOTE_COLLECTION_ID,
  BOT_GROUP_REMOTE_RESOURCE_KIND,
  type ChatMaskAction,
  type BotGroupDetail,
  type BotGroupFailure,
  type BotGroupMessageView,
  type BotGroupPlanView,
  type BotGroupRemoteActionId,
  type BotGroupRemoteChatData,
  type BotGroupSummary,
  type BotGroupThreadShareView,
} from '../../shared/botGroupChat.js';
import type { BotGroupChatService } from './botGroupChatService.js';
import { botGroupActivityAt, chatGroupMembership, projectBotGroupExecutionFailures } from '@cindy/maker-shared/botGroupPresentation';

const FALLBACK_MESSAGES = 20;
const FALLBACK_MESSAGE_CHARS = 280;

type Locale = SupportedLocale;
type Copy = Record<Locale, string>;

const COPY = {
  title: { en: 'Group chats', 'zh-CN': '群聊', 'zh-TW': '群聊', ja: 'グループチャット', ko: '그룹 채팅',
  "es": "Chats grupales",
  "fr": "Discussions de groupe",
  "de": "Gruppenchats",
  "pt-PT": "Conversas de grupo",
  "pt-BR": "Conversas em grupo",
  "id": "Obrolan grup",
  "it": "Chat di gruppo",
  "zh-Hant-x-lzh": "群議",
  "zh-Hans-x-lzh": "群议",
},
  proposed: {
    en: '{name}: plan ready, waiting for you',
    'zh-CN': '{name}：安排好了，等你开始',
    'zh-TW': '{name}：安排好了，等你開始',
    ja: '{name}：分担が決まりました。開始を待っています',
    ko: '{name}: 분담을 정했어요. 시작을 기다려요',

  "es": "{name}: plan listo, esperando tu respuesta",
  "fr": "{name} : plan prêt, en attente de votre part",
  "de": "{name}: Plan bereit, wartet auf dich",
  "pt-PT": "{name}: plano pronto, à sua espera",
  "pt-BR": "{name}: plano pronto, esperando por você",
  "id": "{name}: rencana siap, menunggu kamu",
  "it": "{name}: piano pronto, in attesa di te",
  "zh-Hant-x-lzh": "{name}：籌劃已定，待君啟之",
  "zh-Hans-x-lzh": "{name}：筹划已定，待君启之",
},
  stepDone: {
    en: '{name} is done — continue when ready',
    'zh-CN': '{name}做完了，等你继续',
    'zh-TW': '{name}做完了，等你繼續',
    ja: '{name} が完了しました。続行を待っています',
    ko: '{name} 님이 끝냈어요. 계속을 기다려요',

  "es": "{name} terminó. Continúa cuando quieras.",
  "fr": "{name} a terminé, continuez quand vous voulez",
  "de": "{name} ist fertig – fahre fort, sobald du bereit bist",
  "pt-PT": "{name} terminou — continue quando quiser",
  "pt-BR": "{name} terminou — continue quando quiser",
  "id": "{name} sudah selesai — lanjutkan kapan siap",
  "it": "{name} ha finito — continua quando vuoi",
  "zh-Hant-x-lzh": "{name}已畢，待君續之",
  "zh-Hans-x-lzh": "{name}已毕，待君续之",
},
  stepFailed: {
    en: "{name} didn't finish",
    'zh-CN': '{name}没做完',
    'zh-TW': '{name}沒做完',
    ja: '{name} は完了できませんでした',
    ko: '{name} 님이 끝내지 못했어요',

  "es": "{name} no terminó",
  "fr": "{name} n'a pas terminé",
  "de": "{name} hat die Arbeit nicht abgeschlossen",
  "pt-PT": "{name} não terminou",
  "pt-BR": "{name} não terminou",
  "id": "{name} tidak menyelesaikan",
  "it": "{name} non ha finito",
  "zh-Hant-x-lzh": "{name}未竟",
  "zh-Hans-x-lzh": "{name}未竟",
},
  lastMessage: {
    en: '{name}: {text}',
    'zh-CN': '{name}：{text}',
    'zh-TW': '{name}：{text}',
    ja: '{name}：{text}',
    ko: '{name}: {text}',

  "es": "{name}: {text}",
  "fr": "{name} : {text}",
  "de": "{name}: {text}",
  "pt-PT": "{name}: {text}",
  "pt-BR": "{name}: {text}",
  "id": "{name}: {text}",
  "it": "{name}: {text}",
  "zh-Hant-x-lzh": "{name}：{text}",
  "zh-Hans-x-lzh": "{name}：{text}",
},
  lastMessageYou: {
    en: 'You: {text}',
    'zh-CN': '你：{text}',
    'zh-TW': '你：{text}',
    ja: 'あなた: {text}',
    ko: '나: {text}',
    es: 'Tú: {text}',
    fr: 'Vous : {text}',
    de: 'Du: {text}',
    'pt-PT': 'Eu: {text}',
    'pt-BR': 'Você: {text}',
    id: 'Kamu: {text}',
    "it": "Tu: {text}",
    'zh-Hant-x-lzh': '君：{text}',
    'zh-Hans-x-lzh': '君：{text}',
  },
  task: {
    en: '[Task] {text}',
    'zh-CN': '[任务] {text}',
    'zh-TW': '[任務] {text}',
    ja: '[タスク] {text}',
    ko: '[작업] {text}',
    es: '[Tarea] {text}',
    fr: '[Tâche] {text}',
    de: '[Aufgabe] {text}',
    'pt-PT': '[Tarefa] {text}',
    'pt-BR': '[Tarefa] {text}',
    id: '[Tugas] {text}',
    "it": "[Attività] {text}",
    'zh-Hant-x-lzh': '[事] {text}',
    'zh-Hans-x-lzh': '[事] {text}',
  },
  memberJoined: {
    en: '{name} joined the group',
    'zh-CN': '{name}加入了群聊',
    'zh-TW': '{name}加入了群聊',
    ja: '{name}さんがグループに参加しました',
    ko: '{name} 님이 그룹에 참여했습니다',

  "es": "{name} se unió al grupo",
  "fr": "{name} a rejoint le groupe",
  "de": "{name} ist der Gruppe beigetreten",
  "pt-PT": "{name} juntou-se ao grupo",
  "pt-BR": "{name} se juntou ao grupo",
  "id": "{name} bergabung ke grup",
  "it": "{name} si è unito al gruppo",
  "zh-Hant-x-lzh": "{name}入群議",
  "zh-Hans-x-lzh": "{name}入群议",
},
  sharedReplyYou: {
    en: 'You shared a thread reply',
    'zh-CN': '你贴回了一条话题回复',
    'zh-TW': '你貼回了一則話題回覆',
    ja: 'スレッドの返信を共有しました',
    ko: '스레드 답글을 공유했습니다',

  "es": "Compartiste una respuesta al hilo.",
  "fr": "Vous avez partagé une réponse du fil",
  "de": "Du hast eine Antwort aus einem Thema geteilt",
  "pt-PT": "Partilhou uma resposta a um tópico",
  "pt-BR": "Você compartilhou uma resposta a um tópico",
  "id": "Kamu membagikan balasan Thread",
  "it": "Hai condiviso una risposta a una discussione",
  "zh-Hant-x-lzh": "君貼回一則話題之覆",
  "zh-Hans-x-lzh": "君贴回一则话题之覆",
},
  sharedReply: {
    en: '{name} shared a thread reply',
    'zh-CN': '{name} 贴回了一条话题回复',
    'zh-TW': '{name} 貼回了一則話題回覆',
    ja: '{name} がスレッドの返信を共有しました',
    ko: '{name} 님이 스레드 답글을 공유했습니다',

  "es": "{name} compartió una respuesta al hilo.",
  "fr": "{name} a partagé une réponse du fil",
  "de": "{name} hat eine Antwort aus einem Thema geteilt",
  "pt-PT": "{name} partilhou uma resposta a um tópico",
  "pt-BR": "{name} compartilhou uma resposta a um tópico",
  "id": "{name} membagikan balasan Thread",
  "it": "{name} ha condiviso una risposta a una discussione",
  "zh-Hant-x-lzh": "{name} 貼回一則話題之覆",
  "zh-Hans-x-lzh": "{name} 贴回一则话题之覆",
},
  externalBadge: {
    en: 'External',
    'zh-CN': '外部',
    'zh-TW': '外部',
    ja: '外部',
    ko: '외부',
    es: 'Externo',
    fr: 'Externe',
    de: 'Extern',
    'pt-PT': 'Externo',
    'pt-BR': 'Externo',
    id: 'Eksternal',
    "it": "Esterno",
    'zh-Hant-x-lzh': '外部',
    'zh-Hans-x-lzh': '外部',
  },
} satisfies Record<string, Copy>;

function fill(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => (key in vars ? String(vars[key]) : match));
}

function localized(copy: Copy, vars: Record<string, string | number> = {}): RemoteLocalizedText {
  const { en, ...rest } = copy;
  return {
    fallback: fill(en, vars),
    translations: Object.fromEntries(Object.entries(rest).map(([locale, text]) => [locale, fill(text, vars)])),
  };
}

function groupRef(groupId: string): RemoteResourceRef {
  return { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, kind: BOT_GROUP_REMOTE_RESOURCE_KIND, id: groupId };
}

/** Sidebar line for a group, the same states the desktop sidebar shows.
 *  In-progress executions stay inside the chat so the row keeps showing the latest message. */
export function botGroupRemotePreview(group: BotGroupSummary): RemoteLocalizedText | string | undefined {
  const name = (botId: string | null) => group.members.find((member) => member.botId === botId)?.name ?? '';
  const plan = group.openPlan;
  if (plan?.status === 'proposed') return localized(COPY.proposed, { name: name(group.organizerBotId) });
  if (plan?.status === 'waiting' && plan.currentBotName) {
    return localized(plan.currentStepStatus === 'failed' ? COPY.stepFailed : COPY.stepDone, { name: plan.currentBotName });
  }
  const last = group.lastMessage;
  if (!last) return undefined;
  if (last.authorKind === 'system' && last.noticeCode === 'member-joined')
    return localized(COPY.memberJoined, { name: last.authorName });
  // A share names who posted it; the card's own text is never quoted here.
  if (last.threadShare) {
    return last.authorKind === 'user' && last.isSelf !== false
      ? localized(COPY.sharedReplyYou) : localized(COPY.sharedReply, { name: last.authorName.trim() });
  }
  // A group line always says who spoke (bot-group-chat.md「群里显示什么」第 2 条); a task card is its title.
  const text = (locale: keyof Copy) => last.task ? fill(COPY.task[locale], { text: last.preview }) : last.preview;
  if (last.authorKind === 'user' && last.isSelf !== false) return localizedText(COPY.lastMessageYou, locale => ({ text: text(locale) }));
  const author = last.authorName.trim();
  if (!author) return last.task ? localizedText(COPY.task, () => ({ text: last.preview })) : last.preview;
  return localizedText(COPY.lastMessage, locale => ({ name: author, text: text(locale) }));
}

/** `localized` whose variables depend on the locale (a phrase inside a phrase). */
function localizedText(copy: Copy, vars: (locale: keyof Copy) => Record<string, string | number>): RemoteLocalizedText {
  const { en, ...rest } = copy;
  return {
    fallback: fill(en, vars('en')),
    translations: Object.fromEntries(Object.entries(rest).map(([locale, text]) => [locale, fill(text, vars(locale as keyof Copy))])),
  };
}

export function botGroupRemoteItem(group: BotGroupSummary, readPosition: (groupId: string) => number = () => 0): RemoteCollectionItem {
  const activity = teammateGroupActivity(group);
  const preview = botGroupRemotePreview(group);
  return {
    ref: groupRef(group.id),
    display: {
      title: group.name,
      teammateActivity: activity,
      subtitle: group.members.map((member) => member.name).join('、'),
      ...(preview ? { preview } : {}),
      timestamp: botGroupActivityAt(group),
      lastReplyAt: group.lastReplyAt,
      // Early local groups keep their read position on this computer (server groups on the Chat Server).
      ...(group.serverBacked ? {} : { lastReadAt: readPosition(group.id) }),
      ...(group.external === true ? { badges: [{ tone: 'external', label: localized(COPY.externalBadge), accessibilityLabel: localized(COPY.externalBadge) }] } : {}),
    },
    links: group.members.map((member) => ({
      rel: BOT_GROUP_MEMBER_LINK_REL,
      target: {
        kind: 'resource' as const,
        ref: { collectionId: TEAMMATES_REMOTE_COLLECTION_ID, kind: BOT_REMOTE_RESOURCE_KIND, id: member.botId },
      },
      label: member.name,
    })),
    revision: JSON.stringify([
      activity.phase,
      group.updatedAt,
      group.name,
      group.external === true,
      group.members.map((member) => [member.botId, member.name, member.status]),
      group.organizerBotId,
      group.lastMessage?.createdAt ?? null,
      // Topic replies no longer move the row's message, but they still change what is unread;
      // a task card's title may change in place.
      group.lastReplyAt ?? null,
      group.lastMessage?.preview ?? null,
      group.openPlan,
      group.speakingBotIds,
      group.planningBotId,
      group.serverBacked ? null : readPosition(group.id),
    ]),
  };
}

function withoutPaths(attachments: BotGroupMessageView['attachments']): BotGroupMessageView['attachments'] {
  return attachments.map((attachment) => ({ ...attachment, path: null }));
}

/** A shared reply carries its own attachments, downloaded to this computer. */
function shareWithoutPaths(share: BotGroupThreadShareView): BotGroupThreadShareView {
  return share.attachments.length > 0 ? { ...share, attachments: withoutPaths(share.attachments) } : share;
}

function canSetAutoContinue(detail: BotGroupDetail, plan: BotGroupPlanView): boolean {
  return detail.serverBacked === true && detail.singleSpeaker === true && !detail.archived && !detail.dissolvedAt
    && detail.openPlan?.id === plan.id && plan.kind === 'work' && plan.canManage === true
    && typeof plan.autoContinue === 'boolean' && ['proposed', 'running', 'waiting'].includes(plan.status);
}

/** Host paths stay on the computer; the phone gets the folder name and attachment names only. */
export function botGroupRemoteChatData(detail: BotGroupDetail, executionAvailable = true): BotGroupRemoteChatData {
  return {
    ...detail,
    ...(executionAvailable ? {} : { supportsGroupExecution: false, round: { ...detail.round, canStop: false, canContinue: false } }),
    projectDir: null,
    projectDirName: detail.projectDir ? path.basename(detail.projectDir) : null,
    plans: detail.plans.map((plan) => ({ ...plan, workDir: null,
      canSetAutoContinue: executionAvailable && canSetAutoContinue(detail, plan),
      ...(!executionAvailable ? { canStop: false, canAdd: false, canManage: false,
        steps: plan.steps.map(step => ({ ...step, canStop: false })) } : {}),
    })),
    // Older phones consume message views only; derive from this read's state here.
    messages: projectBotGroupExecutionFailures(detail.messages, detail.executionFailures).map((message) => {
      const view = message.attachments.length > 0 ? { ...message, attachments: withoutPaths(message.attachments) } : message;
      return view.threadShare ? { ...view, threadShare: shareWithoutPaths(view.threadShare) } : view;
    }),
    ...(detail.threadShareUpdates ? { threadShareUpdates: Object.fromEntries(Object.entries(detail.threadShareUpdates)
      .map(([id, share]) => [id, shareWithoutPaths(share)])) } : {}),
    supportsAttachments: executionAvailable,
    canStopAll: false,
    supportsScopedStop: executionAvailable && detail.serverBacked === true && detail.singleSpeaker === true,
    supportsReadReceipts: detail.serverBacked === true && (executionAvailable || detail.readSequence !== undefined),
    ...(detail.serverBacked === true ? {} : { supportsLocalReadSync: true }),
    supportsPersonalMask: executionAvailable && detail.serverBacked === true,
    supportsMemberRemoval: detail.serverBacked === true,
    supportsOwnBotRemoval: detail.serverBacked === true,
    supportsSettingsManagement: detail.serverBacked === true,
    ...(detail.serverBacked && detail.supportsGroupAssistant && executionAvailable ? { supportsAssistantManagement: true } : {}),
  };
}

function fallbackMarkdown(detail: BotGroupDetail): string {
  const lines = detail.messages
    .filter((message) => (message.kind === 'message' || (message.kind === 'notice' && message.authorKind === 'system' &&
      (message.noticeCode === 'member-joined' || message.noticeCode === null))) &&
      (message.content.trim() || message.attachments.length > 0))
    .slice(-FALLBACK_MESSAGES)
    .map((message) => {
      // Older phones cannot show attachments; they still see what was attached.
      const attached = message.attachments.map((attachment) => `📎 ${attachment.name}`).join(' ');
      const text = [message.content.replace(/\s+/g, ' ').trim(), attached].filter(Boolean).join(' ');
      const clipped = Array.from(text).length > FALLBACK_MESSAGE_CHARS
        ? `${Array.from(text).slice(0, FALLBACK_MESSAGE_CHARS - 1).join('')}…`
        : text;
      if (message.authorKind === 'system') return clipped;
      return message.authorKind === 'user' ? `> ${clipped}` : `**${message.authorName}**: ${clipped}`;
    });
  return lines.length > 0 ? lines.join('\n\n') : detail.name;
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** A refused action reports the group's own error code so controllers can word it. */
function refuse(result: BotGroupFailure): never {
  throw new RemoteResourceRegistryError(result.errorCode === 'NOT_FOUND' ? 'NOT_FOUND' : 'INVALID_PARAMS', result.errorCode);
}

/** Server membership authorizes human/foreign members; local Bot hiding still applies. */
async function visibleGroups<T extends Pick<BotGroupSummary, 'members' | 'serverBacked'>>(groups: readonly T[], remoteVisibility: (botIds: readonly string[]) => Promise<Map<string, boolean>>): Promise<T[]> {
  const localMembers = (group: T) => group.members.filter(member => !group.serverBacked || (member.actorKind === 'bot' && member.isOwned));
  const visibility = await remoteVisibility(groups.flatMap(group => localMembers(group).map(member => member.botId)));
  return groups.filter(group => localMembers(group).every(member => (group.serverBacked && !visibility.has(member.botId)) || visibility.get(member.botId) === true));
}

async function assertBotsVisible(botIds: readonly string[], remoteVisibility: (botIds: readonly string[]) => Promise<Map<string, boolean>>, server?: BotGroupRemoteService['chatServer']): Promise<void> {
  const visibility = await remoteVisibility(botIds);
  // Only absent local rows can be resolved account-wide. A hidden local row is
  // never made remotely visible by also appearing in the cloud directory.
  const missing = botIds.filter(botId => !visibility.has(botId));
  if (missing.length && server) {
    const owned = await server.ownedBots();
    if (owned.ok) for (const bot of owned.bots) {
      if (bot.botId && missing.includes(bot.botId)) visibility.set(bot.botId, true);
    }
  }
  if (botIds.some((botId) => visibility.get(botId) !== true)) {
    throw new RemoteResourceRegistryError('INVALID_PARAMS', 'MEMBER_UNAVAILABLE');
  }
}

export interface BotGroupRemoteResourcePorts {
  captureScope(): () => boolean;
  remoteVisibility(botIds: readonly string[]): Promise<Map<string, boolean>>;
  readPosition?(groupId: string): number;
  markRead?(groupId: string, at: number): void;
  /** Capture the verified controller's current write authority before any asynchronous precheck. */
  captureWrite?(context: RemoteResourceHostContext): () => void;
  /** Bind each asynchronous server write to this verified controller's authority. */
  runWrite?(context: RemoteResourceHostContext, run: () => Promise<RemoteActionInvokeResponse>): Promise<RemoteActionInvokeResponse>;
  /** G1 exposes group data and management before group execution is installed. */
  executionAvailable?: boolean;
  /** A Host advertises execution only to controllers that negotiated it. */
  hostExecutionReady?(): boolean;
}

/** G1 only needs server-backed data and management; Desktop also supplies execution methods. */
type ExecutionMethods = Pick<BotGroupChatService,
  'sendMessage' | 'continueRound' | 'stopRound' | 'startPlan' | 'dismissPlan' | 'continuePlan' | 'retryPlan' | 'editPlanStep'>;
export type BotGroupRemoteService = Pick<BotGroupChatService,
  'listGroups' | 'getGroup' | 'createGroup' | 'updateGroup' | 'setMembers' | 'deleteGroup'> & Partial<ExecutionMethods> & {
  getExecutionGroup?: BotGroupChatService['getGroup'];
  chatServer?: Pick<NonNullable<BotGroupChatService['chatServer']>, 'manage' | 'ownedBots'>
    & Partial<Pick<NonNullable<BotGroupChatService['chatServer']>, 'readers' | 'mask' | 'mentions'>>;
};

/** Shared controller projection and action rules; Desktop and Node Host supply their own service. */
export function createBotGroupRemoteResourceProvider(
  service: () => BotGroupRemoteService | null,
  ports: BotGroupRemoteResourcePorts,
): RemoteResourceProvider {

  const requireService = (): BotGroupRemoteService => {
    const current = service();
    if (!current) throw new RemoteResourceRegistryError('NOT_FOUND', 'HOST_NOT_READY');
    return current;
  };
  const executionNegotiated = (client: { primitives: readonly string[] }) =>
    client.primitives.includes(BOT_GROUP_EXECUTION_PRIMITIVE) && ports.hostExecutionReady?.() === true;
  const readOnlyUnsupported = (client: { primitives: readonly string[] }) =>
    ports.executionAvailable === false && !client.primitives.includes(BOT_GROUP_READ_ONLY_PRIMITIVE) && !executionNegotiated(client);

  /** The group, if a phone may see it right now. */
  const readVisibleGroup = async (groupId: string, execution = false): Promise<BotGroupDetail> => {
    const owner = requireService();
    const result = execution && owner.getExecutionGroup ? await owner.getExecutionGroup(groupId) : await owner.getGroup(groupId);
    if (!result.ok) refuse(result);
    const [visible] = await visibleGroups([result.group], ports.remoteVisibility);
    if (!visible) throw new RemoteResourceRegistryError('NOT_FOUND', 'NOT_FOUND');
    return visible;
  };

  return {
    collection: {
      id: BOT_GROUP_REMOTE_COLLECTION_ID,
      resourceKind: BOT_GROUP_REMOTE_RESOURCE_KIND,
      title: localized(COPY.title),
      icon: { name: 'users', fallbackText: '••' },
      actions: [{ id: 'create' satisfies BotGroupRemoteActionId, label: localized(COPY.title) }],
    },

    async list(_context, request) {
      if (readOnlyUnsupported(request.client)) return { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, revision: 'read-only-unsupported', items: [] };
      const scopeCurrent = ports.captureScope();
      const result = await requireService().listGroups();
      if (!result.ok) refuse(result);
      const groups = await visibleGroups(result.groups.filter(group => !group.archived), ports.remoteVisibility);
      if (!scopeCurrent()) throw new RemoteResourceRegistryError('NOT_FOUND', 'Account changed');
      const query = request.query?.trim().toLocaleLowerCase() ?? '';
      const matched = query
        ? groups.filter((group) =>
          [group.name, ...group.members.map((member) => member.name)].some((value) => value.toLocaleLowerCase().includes(query)))
        : groups;
      const items = matched.slice(0, request.limit ?? 200).map(group => botGroupRemoteItem(group, ports.readPosition));
      return {
        collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
        revision: items.map((item) => item.revision).join('|'),
        items,
      };
    },

    async get(_context, request) {
      if (readOnlyUnsupported(request.client)) throw new RemoteResourceRegistryError('UNSUPPORTED_CAPABILITY', 'Read-only group client required');
      const scopeCurrent = ports.captureScope();
      const negotiated = executionNegotiated(request.client);
      const detail = await readVisibleGroup(request.ref.id, negotiated);
      if (!scopeCurrent()) throw new RemoteResourceRegistryError('NOT_FOUND', 'Account changed');
      const hostExecution = negotiated && executionNegotiated(request.client);
      if (readOnlyUnsupported(request.client)) throw new RemoteResourceRegistryError('UNSUPPORTED_CAPABILITY', 'Group execution is unavailable');
      const executionAvailable = hostExecution || ports.executionAvailable !== false;
      const resource: RemoteResource = {
        ...botGroupRemoteItem(detail, ports.readPosition),
        blocks: [
          hostExecution || request.client.primitives.includes(BOT_GROUP_CHAT_PRIMITIVE) || request.client.primitives.includes(BOT_GROUP_READ_ONLY_PRIMITIVE)
            ? {
              id: 'chat',
              primitive: hostExecution ? BOT_GROUP_EXECUTION_PRIMITIVE
                : executionAvailable ? BOT_GROUP_CHAT_PRIMITIVE : BOT_GROUP_READ_ONLY_PRIMITIVE,
              fallbackMarkdown: fallbackMarkdown(detail),
              data: { ...botGroupRemoteChatData(detail, executionAvailable), ...(hostExecution ? {
                supportsGroupExecution: true, supportsPersonalMask: false, supportsAttachments: false,
              } : {}) },
            }
            // Desktop hosts preserve the existing markdown fallback for older controllers.
            : { id: 'chat', primitive: 'markdown', fallbackMarkdown: fallbackMarkdown(detail) },
        ],
      };
      return resource;
    },

    async invoke(context, request): Promise<RemoteActionInvokeResponse> {
      if (readOnlyUnsupported(request.client)) throw new RemoteResourceRegistryError('UNSUPPORTED_CAPABILITY', 'Read-only group client required');
      const run = async (): Promise<RemoteActionInvokeResponse> => {
      const assertWrite = ports.captureWrite?.(context) ?? (() => undefined);
      assertWrite();
      // Checks read the current account's data; a switch before the write must not let them
      // authorize a change to the next account.
      const scopeCurrent = ports.captureScope();
      const ownerService = (): BotGroupRemoteService => {
        if (!scopeCurrent()) throw new RemoteResourceRegistryError('NOT_FOUND', 'Account changed');
        assertWrite();
        return requireService();
      };
      const actionId = request.actionId as BotGroupRemoteActionId;
      const readOnlyAction = [
        'create', 'update', 'set-members', 'add-member', 'remove-member', 'delete', 'dissolve', 'leave',
        'read', 'readers', 'notifications',
      ].includes(actionId);
      const assertExecution = () => {
        if (!readOnlyAction && ports.executionAvailable === false && !executionNegotiated(request.client))
          throw new RemoteResourceRegistryError('UNSUPPORTED_CAPABILITY', 'Group execution is unavailable');
      };
      assertExecution();
      const input = recordOf(request.input);
      const botIdsInput = (): string[] =>
        Array.isArray(input.botIds) ? input.botIds.filter((id): id is string => typeof id === 'string') : [];

      if (actionId === 'create') {
        const botIds = botIdsInput();
        await assertBotsVisible(botIds, ports.remoteVisibility, ownerService().chatServer);
        const created = await ownerService().createGroup({ name: input.name, botIds });
        if (!created.ok) refuse(created);
        return {
          effects: [
            { kind: 'refresh-collection', collectionId: BOT_GROUP_REMOTE_COLLECTION_ID },
            { kind: 'navigate', target: { kind: 'resource', ref: groupRef(created.groupId) } },
          ],
        };
      }

      const groupId = request.resourceRef?.collectionId === BOT_GROUP_REMOTE_COLLECTION_ID
        ? request.resourceRef.id
        : null;
      if (!groupId) throw new RemoteResourceRegistryError('INVALID_PARAMS', 'INVALID_PARAMS');
      // Personal state is authorized by the account's historical membership, even after leave.
      if (actionId === 'hide') {
        const server = ownerService().chatServer;
        if (!server) throw new RemoteResourceRegistryError('INVALID_PARAMS', 'LIFECYCLE_UNAVAILABLE');
        const hidden = await server.manage({ groupId, action: { type: 'hide' } });
        if (!hidden.ok) refuse(chatGroupFailure(new Error(hidden.errorCode)));
        return { result: { listState: hidden.listState }, effects: [{ kind: 'refresh-collection', collectionId: BOT_GROUP_REMOTE_COLLECTION_ID }] };
      }
      // Every action re-checks that the phone may still see this group, and any teammate it names.
      const executionProjection = ['assistantDevice', 'cancelAssistantDeviceWait', 'set-assistant', 'plan-auto-continue'].includes(actionId);
      const visibleGroup = await readVisibleGroup(groupId, executionProjection && executionNegotiated(request.client));
      // New controllers bind a write to the snapshot they edited. Older controllers
      // retain their existing actions; the server remains the final permission owner.
      if (visibleGroup.serverBacked && input.expectedRevision !== undefined) {
        if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision !== visibleGroup.revision)
          throw new RemoteResourceRegistryError('INVALID_PARAMS', 'PRECONDITION_FAILED');
      }
      if (actionId === 'add-member') {
        if (!visibleGroup.serverBacked || typeof input.botId !== 'string')
          throw new RemoteResourceRegistryError('INVALID_PARAMS', 'INVALID_PARAMS');
        await assertBotsVisible([input.botId], ports.remoteVisibility, ownerService().chatServer);
      }
      const candidateId = actionId === 'update' ? input.organizerBotId : actionId === 'plan-edit' ? input.botId : undefined;
      if (typeof candidateId === 'string') {
        const member = visibleGroup.members.find(member => member.botId === candidateId);
        if (visibleGroup.serverBacked) {
          if (!member || member.actorKind !== 'bot' || member.status !== 'active')
            throw new RemoteResourceRegistryError('INVALID_PARAMS', 'MEMBER_UNAVAILABLE');
        } else await assertBotsVisible([candidateId], ports.remoteVisibility);
      }
      if (actionId === 'set-members') {
        // Preserve existing server members; additions must be visible local or owned cloud companions.
        const currentMemberIds = new Set(visibleGroup.members.map(member => member.botId));
        await assertBotsVisible(botIdsInput().filter(botId => !currentMemberIds.has(botId)), ports.remoteVisibility, visibleGroup.serverBacked ? ownerService().chatServer : undefined);
      }
      const current = ownerService();
      assertExecution();
      const execution = <K extends keyof ExecutionMethods>(name: K): ExecutionMethods[K] => {
        assertExecution();
        const action = current[name];
        if (!action) throw new RemoteResourceRegistryError('UNSUPPORTED_CAPABILITY', 'Group execution is unavailable');
        return action as ExecutionMethods[K];
      };
      const planInput = { groupId, planId: input.planId };
      let result: { ok: true } | BotGroupFailure;
      switch (actionId) {
        case 'send':
          result = await execution('sendMessage')({
            groupId,
            text: input.text,
            mentions: input.mentions,
            clientId: input.clientId,
            division: input.division === true,
            ...(input.quote !== undefined ? { quote: input.quote } : {}),
            ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
          }, { controllerDeviceId: context.controllerDeviceId });
          break;
        case 'mask':
        case 'mask-mentions': {
          if (!visibleGroup.serverBacked || !current.chatServer?.mask || !current.chatServer.mentions)
            throw new RemoteResourceRegistryError('INVALID_PARAMS', 'UNSUPPORTED_OPERATION');
          // The ordinary account-scoped API validates the complete input and keeps
          // the mask owner separate from the group's administrator.
          const receipt = actionId === 'mask'
            ? await current.chatServer.mask({ groupId, action: input.action as ChatMaskAction | undefined, operationId: input.operationId as string | undefined })
            : await current.chatServer.mentions({ groupId, ...(input.history === true ? { history: true } : {}), before: input.before as string | undefined,
              readIds: input.readIds as string[] | undefined, operationId: input.operationId as string | undefined,
              originalId: input.originalId as string | undefined });
          if (!receipt.ok) throw new RemoteResourceRegistryError('INVALID_PARAMS', receipt.errorCode);
          ownerService();
          return { result: receipt, effects: [] };
        }
        case 'assistantDevice': {
          const deviceId = input.deviceId;
          if (!current.chatServer || typeof deviceId !== 'string' || !visibleGroup.assistantComputers?.some(device => device.id === deviceId))
            throw new RemoteResourceRegistryError('INVALID_PARAMS', 'DEVICE_UNAVAILABLE');
          const receipt = await current.chatServer.manage({ groupId, action: { type: 'assistantDevice', deviceId } });
          if (!receipt.ok) refuse(chatGroupFailure(new Error(receipt.errorCode)));
          return { effects: [{ kind: 'refresh-collection', collectionId: BOT_GROUP_REMOTE_COLLECTION_ID }] };
        }
        case 'cancelAssistantDeviceWait': {
          // Only a request this account sees as its own wait for a computer.
          const executionId = input.executionId;
          if (!current.chatServer || typeof executionId !== 'string' || !visibleGroup.assistantDeviceWaits?.some(wait => wait.executionId === executionId))
            throw new RemoteResourceRegistryError('INVALID_PARAMS', 'INVALID_PARAMS');
          const receipt = await current.chatServer.manage({ groupId, action: { type: 'cancelAssistantDeviceWait', executionId } });
          if (!receipt.ok) refuse(chatGroupFailure(new Error(receipt.errorCode)));
          return { effects: [{ kind: 'refresh-collection', collectionId: BOT_GROUP_REMOTE_COLLECTION_ID }] };
        }
        case 'set-assistant': {
          if (!visibleGroup.serverBacked || !visibleGroup.supportsGroupAssistant || !current.chatServer)
            throw new RemoteResourceRegistryError('INVALID_PARAMS', 'UNSUPPORTED_OPERATION');
          if (visibleGroup.archived || visibleGroup.dissolvedAt || !chatGroupMembership(visibleGroup).manager)
            throw new RemoteResourceRegistryError('INVALID_PARAMS', 'ROLE_REQUIRED');
          if (typeof input.assistant !== 'boolean' || typeof input.expectedRevision !== 'number')
            throw new RemoteResourceRegistryError('INVALID_PARAMS', 'INVALID_PARAMS');
          const receipt = await current.chatServer.manage({ groupId, action: { type: 'update', assistant: input.assistant,
            expectedRevision: input.expectedRevision, name: visibleGroup.name, topic: visibleGroup.topic ?? '', description: visibleGroup.description ?? '' } });
          if (!receipt.ok) refuse(chatGroupFailure(new Error(receipt.errorCode)));
          result = { ok: true };
          break;
        }
        case 'notifications': {
          if (!visibleGroup.supportsNotificationSettings || !current.chatServer || !['all', 'mentions', 'none'].includes(String(input.mode)))
            throw new RemoteResourceRegistryError('INVALID_PARAMS', 'INVALID_PARAMS');
          const receipt = await current.chatServer.manage({ groupId, action: { type: 'notifications', mode: input.mode as 'all' | 'mentions' | 'none' } });
          if (!receipt.ok) refuse(chatGroupFailure(new Error(receipt.errorCode)));
          return { effects: [] };
        }
        case 'readers': {
          // Read-only: who has read one message, with the host's names. Hosts without it answer UNSUPPORTED_OPERATION.
          if (!visibleGroup.serverBacked || !current.chatServer?.readers || typeof input.messageId !== 'string')
            throw new RemoteResourceRegistryError('INVALID_PARAMS', 'UNSUPPORTED_OPERATION');
          const receipt = await current.chatServer.readers({ groupId, messageId: input.messageId });
          if (!receipt.ok) throw new RemoteResourceRegistryError('INVALID_PARAMS', receipt.errorCode);
          ownerService();
          return { result: receipt, effects: [] };
        }
        case 'read': {
          if (!visibleGroup.serverBacked) {
            // Early local group: the device showed it up to `at` (host time), never past its latest message.
            const at = input.at;
            if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) throw new RemoteResourceRegistryError('INVALID_PARAMS', 'INVALID_PARAMS');
            const latest = Math.max(visibleGroup.lastReplyAt ?? 0, visibleGroup.lastMessage?.createdAt ?? 0);
            if (latest > 0) ports.markRead?.(groupId, Math.min(Math.floor(at), latest));
            return { effects: [] };
          }
          if (!current.chatServer || typeof input.messageId !== 'string')
            throw new RemoteResourceRegistryError('INVALID_PARAMS', 'INVALID_PARAMS');
          const receipt = await current.chatServer.manage({ groupId, action: { type: 'read', messageId: input.messageId } });
          if (!receipt.ok) refuse(chatGroupFailure(new Error(receipt.errorCode)));
          return { effects: [] };
        }
        case 'continue':
          result = await execution('continueRound')(groupId);
          break;
        case 'stop':
          if (input.scope !== undefined && input.scope !== 'all') throw new RemoteResourceRegistryError('INVALID_PARAMS', 'INVALID_PARAMS');
          if (input.scope === 'all')
            throw new RemoteResourceRegistryError('INVALID_PARAMS', 'ROLE_REQUIRED');
          result = await execution('stopRound')(groupId, input.scope);
          break;
        case 'update': {
          // A phone cannot point the group at a folder on this computer.
          const patch: Record<string, unknown> = { groupId };
          for (const key of ['name', 'replyMode', 'speakingMode', 'organizerBotId', 'allowMentionAllBots', 'allowMemberMentionAll', 'allowMemberInvites'] as const) {
            if (input[key] !== undefined) patch[key] = input[key];
          }
          if (input.expectedRevision !== undefined) patch.expectedRevision = input.expectedRevision;
          result = await current.updateGroup(patch);
          break;
        }
        case 'remove-member': {
          const member = visibleGroup.members.find(member => member.actorId === input.actorId);
          if (!visibleGroup.serverBacked || !current.chatServer || !member?.actorId)
            throw new RemoteResourceRegistryError('INVALID_PARAMS', 'NOT_FOUND');
          const removed = await current.chatServer.manage({ groupId, action: { type: 'member', action: 'remove', actorId: member.actorId } });
          if (!removed.ok) refuse(chatGroupFailure(new Error(removed.errorCode)));
          result = { ok: true };
          break;
        }
        case 'set-members':
          result = await current.setMembers({ groupId, botIds: botIdsInput() });
          break;
        case 'add-member':
          result = await current.setMembers({ groupId, botIds: [input.botId as string], addOnly: true });
          break;
        case 'dissolve':
        case 'leave': {
          if (!visibleGroup.serverBacked || !current.chatServer)
            throw new RemoteResourceRegistryError('INVALID_PARAMS', 'LIFECYCLE_UNAVAILABLE');
          const self = visibleGroup.members.find(member => member.isSelf);
          if (actionId === 'leave' && !self?.actorId) throw new RemoteResourceRegistryError('INVALID_PARAMS', 'NOT_FOUND');
          const receipt = await current.chatServer.manage({ groupId, action: actionId === 'dissolve'
            ? { type: 'dissolve', expectedRevision: input.expectedRevision as number }
            : { type: 'member', action: 'leave', actorId: self!.actorId! } });
          if (!receipt.ok) refuse(chatGroupFailure(new Error(receipt.errorCode)));
          return { effects: [{ kind: 'refresh-collection', collectionId: BOT_GROUP_REMOTE_COLLECTION_ID }] };
        }
        case 'delete':
          if (visibleGroup.serverBacked && input.expectedRevision !== undefined) {
            if (!current.chatServer || !visibleGroup.members.some(member => member.isOwned && member.role === 'owner'))
              throw new RemoteResourceRegistryError('INVALID_PARAMS', 'PERMISSION_DENIED');
            const archived = await current.chatServer.manage({ groupId, action: { type: 'archive', archived: true, expectedRevision: visibleGroup.revision! } });
            if (!archived.ok) refuse(chatGroupFailure(new Error(archived.errorCode)));
            return { effects: [{ kind: 'refresh-collection', collectionId: BOT_GROUP_REMOTE_COLLECTION_ID }] };
          }
          result = await current.deleteGroup(groupId);
          if (!result.ok) refuse(result);
          return { effects: [{ kind: 'refresh-collection', collectionId: BOT_GROUP_REMOTE_COLLECTION_ID }] };
        case 'plan-start':
          result = await execution('startPlan')(planInput);
          break;
        case 'plan-dismiss':
          result = await execution('dismissPlan')(planInput);
          break;
        case 'plan-continue':
          result = await execution('continuePlan')(planInput);
          break;
        case 'plan-retry':
          result = await execution('retryPlan')(planInput);
          break;
        case 'plan-auto-continue': {
          if (typeof input.autoContinue !== 'boolean') throw new RemoteResourceRegistryError('INVALID_PARAMS', 'INVALID_PARAMS');
          const plan = visibleGroup.plans.find(plan => plan.id === input.planId);
          if (!plan || !canSetAutoContinue(visibleGroup, plan)) throw new RemoteResourceRegistryError('INVALID_PARAMS', 'PERMISSION_DENIED');
          if (input.expectedPlanRevision !== undefined && (!Number.isSafeInteger(input.expectedPlanRevision) || input.expectedPlanRevision !== plan.revision))
            throw new RemoteResourceRegistryError('INVALID_PARAMS', 'PRECONDITION_FAILED');
          result = await current.updateGroup({ groupId, autoContinue: input.autoContinue });
          break;
        }
        case 'plan-edit':
          result = await execution('editPlanStep')({ ...planInput, position: input.position, action: input.action, botId: input.botId,
            ...(input.action === 'skip' ? { executionId: input.executionId } : {}) });
          break;
        default:
          throw new RemoteResourceRegistryError('INVALID_PARAMS', 'INVALID_PARAMS');
      }
      if (!result.ok) refuse(result);
      return { effects: [{ kind: 'refresh-resource', ref: groupRef(groupId) }] };
      };
      return ports.runWrite ? ports.runWrite(context, run) : run();
    },
  };
}
