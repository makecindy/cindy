import { createHash } from 'node:crypto';
import { botGroupPictureUrl } from '@cindy/maker-shared/botGroupChat';

import type {
  RemoteCollectionItem,
  RemoteLocalizedText,
  RemoteResource,
  RemoteResourceStatus,
} from '@cindy/device-link';

import type { BotRemoteResourceSource } from './bots.js';
import { isBotVisibleRemotely } from './botRemoteVisibility.js';
import { isCompanionShadowed } from '../../companion-cloud/homes.js';
import { isManagedBotAvatarUrl } from '../../../shared/botAvatarValue.js';

export const TEAMMATES_REMOTE_COLLECTION_ID = 'teammates';
export const BOT_REMOTE_RESOURCE_KIND = 'bot';
export const BOT_FOLLOWING_LINK_REL = 'following';

export const TEAMMATES_TITLE: RemoteLocalizedText = {
  fallback: 'Buddies',
  translations: {
    'zh-CN': '所有伙伴',
    'zh-TW': '所有夥伴',
    ja: 'すべての仲間',
    ko: '모든 동반자',
    "es":"Amigos","fr":"Amis","de":"Freunde","pt-PT":"Amigos","pt-BR":"Amigos","id":"Rekan","zh-Hant-x-lzh":"諸同伴","zh-Hans-x-lzh":"诸同伴"},
};

const STATUS_COPY: Readonly<Record<string, RemoteResourceStatus>> = {
  active: {
    label: {
      fallback: 'Available',
      translations: { 'zh-CN': '可用', 'zh-TW': '可用', ja: '利用可能', ko: '사용 가능' , "es":"Disponible","fr":"Disponible","de":"Verfügbar","pt-PT":"Disponível","pt-BR":"Disponível","id":"Tersedia","zh-Hant-x-lzh":"可用","zh-Hans-x-lzh":"可用"},
    },
    tone: 'positive',
  },
  paused: {
    label: {
      fallback: 'Paused',
      translations: { 'zh-CN': '已暂停', 'zh-TW': '已暫停', ja: '一時停止中', ko: '일시 중지됨' , "es":"En pausa","fr":"En pause","de":"Pausiert","pt-PT":"Em pausa","pt-BR":"Pausado","id":"Dijeda","zh-Hant-x-lzh":"已暫停","zh-Hans-x-lzh":"已暂停"},
    },
    tone: 'neutral',
  },
  archived: {
    label: {
      fallback: 'Archived',
      translations: { 'zh-CN': '已归档', 'zh-TW': '已歸檔', ja: 'アーカイブ済み', ko: '보관됨' , "es":"Archivado","fr":"Archivé","de":"Archiviert","pt-PT":"Arquivado","pt-BR":"Arquivado","id":"Diarsipkan","zh-Hant-x-lzh":"已封存","zh-Hans-x-lzh":"已归档"},
    },
    tone: 'neutral',
  },
  error: {
    label: {
      fallback: 'Needs attention',
      translations: { 'zh-CN': '需要关注', 'zh-TW': '需要注意', ja: '確認が必要', ko: '확인 필요' , "es":"Requiere atención","fr":"Attention requise","de":"Handlungsbedarf","pt-PT":"Requer atenção","pt-BR":"Precisa de atenção","id":"Perlu perhatian","zh-Hant-x-lzh":"需留意","zh-Hans-x-lzh":"需留意"},
    },
    tone: 'critical',
  },
  deleting: {
    label: {
      fallback: 'Deleting',
      translations: { 'zh-CN': '删除中', 'zh-TW': '刪除中', ja: '削除中', ko: '삭제 중' , "es":"Eliminando","fr":"Suppression en cours","de":"Wird gelöscht","pt-PT":"A eliminar","pt-BR":"Excluindo","id":"Sedang dihapus","zh-Hant-x-lzh":"方刪","zh-Hans-x-lzh":"方删"},
    },
    tone: 'neutral',
  },
};

const ATTENTION_COPY: RemoteLocalizedText = {
  fallback: 'Needs attention',
  translations: {
    'zh-CN': '需要关注',
    'zh-TW': '需要注意',
    ja: '確認が必要',
    ko: '확인 필요',
    "es":"Requiere atención","fr":"Attention requise","de":"Handlungsbedarf","pt-PT":"Requer atenção","pt-BR":"Precisa de atenção","id":"Perlu perhatian","zh-Hant-x-lzh":"需留意","zh-Hans-x-lzh":"需留意"},
};

function resourceRef(id: string) {
  return {
    collectionId: TEAMMATES_REMOTE_COLLECTION_ID,
    kind: BOT_REMOTE_RESOURCE_KIND,
    id,
  } as const;
}

function sourceRevision(source: BotRemoteResourceSource): string {
  return [
    source.currentVersion,
    source.invitation?.stage ?? '',
    source.updatedAt,
    source.lastMessageRole ?? '',
    source.lastMessageAt ?? 0,
    source.lastReplyAt ?? 0,
    source.lastReadAt ?? 0,
    source.unreadCount ?? '',
    source.topicUnreadCount ?? '',
    source.topicTimestamp ?? '',
    source.topicPreview ? createHash('sha256').update(source.topicPreview).digest('hex').slice(0, 16) : '',
    source.hiddenAt ?? 0,
    source.pinnedAt ?? 0,
    source.activityAt,
    source.canonicalSessionId ?? '',
    source.needsAttention ? 1 : 0,
    source.hasPendingChoice ? 1 : 0,
    source.inboxSnooze?.snoozedUntil ?? '',
    source.inboxSnooze?.snoozedAt ?? '',
    source.inboxSnooze?.userSendAt ?? '',
    followingDigest(source.followingSessionIds ?? []),
  ].join(':');
}

function followingDigest(sessionIds: readonly string[]): string {
  if (!sessionIds.length) return '';
  return createHash('sha256').update(sessionIds.join('\n')).digest('hex').slice(0, 16);
}

export function botRemoteCollectionItemFromSource(
  source: BotRemoteResourceSource,
): RemoteCollectionItem {
  const fallbackText = Array.from(source.name.trim())[0] ?? 'C';
  const status = source.needsAttention
    ? { label: ATTENTION_COPY, tone: 'warning' as const }
    : STATUS_COPY[source.status] ?? { label: source.status || 'Unknown', tone: 'neutral' };
  return {
    ref: resourceRef(source.id),
    display: {
      title: source.name,
      teammateActivity: { ...(source.hasPendingChoice ? { hasPendingChoice: true } : {}), phase: source.needsAttention ? 'error'
        : source.lastMessageRole === 'assistant' && source.lastMessageAt === source.lastReplyAt ? 'completed' : 'idle' },
      lastReplyAt: source.lastReplyAt ?? 0,
      ...(source.lastReadAt !== undefined ? { lastReadAt: source.lastReadAt } : {}),
      ...(source.unreadCount !== undefined ? { unreadCount: source.unreadCount } : {}),
      ...(source.topicUnreadCount !== undefined ? { topicUnreadCount: source.topicUnreadCount } : {}),
      ...(source.topicPreview ? { topicPreview: source.topicPreview } : {}),
      ...(source.topicTimestamp ? { topicTimestamp: source.topicTimestamp } : {}),
      ...(source.inboxSnooze ? { inboxSnooze: source.inboxSnooze } : {}),
      pinned: Boolean(source.pinnedAt),
      ...(source.pinnedAt ? { pinnedAt: source.pinnedAt } : {}),
      ...(source.description ? { subtitle: source.description } : {}),
      ...(source.lastMessagePreview && (source.lastMessageRole === 'assistant' || source.lastMessageRole === 'user') ? { previewRole: source.lastMessageRole } : {}),
      ...(source.lastMessagePreview ? { preview: source.lastMessagePreview } : {}),
      ...(source.activityAt ? { timestamp: source.activityAt } : {}),
      avatar: {
        kind: source.avatar.startsWith('cindy://avatar/')
          ? 'asset'
          : isManagedBotAvatarUrl(source.avatar)
            ? 'media'
            : botGroupPictureUrl(source.avatar)
              ? 'image'
              : source.avatar
                ? 'emoji'
                : 'text',
        value: source.avatar,
        fallbackText,
        color: source.avatarColor,
      },
      status,
      ...(source.needsAttention
        ? { badges: [{ accessibilityLabel: ATTENTION_COPY, tone: 'warning' as const }] }
        : {}),
    },
    links: [
      ...(source.canonicalSessionId
        ? [{ rel: 'conversation', target: { kind: 'session' as const, sessionId: source.canonicalSessionId } }]
        : []),
      ...(source.followingSessionIds ?? []).map((sessionId) => ({
        rel: BOT_FOLLOWING_LINK_REL,
        target: { kind: 'session' as const, sessionId },
      })),
    ],
    revision: sourceRevision(source),
  };
}

export function visibleBotRemoteResourceSources(
  sources: readonly BotRemoteResourceSource[],
): BotRemoteResourceSource[] {
  return sources
    .filter(source => isBotVisibleRemotely(source) && !isCompanionShadowed(source.id))
    .sort((left, right) => {
      const pinned = Number(Boolean(right.pinnedAt)) - Number(Boolean(left.pinnedAt));
      return pinned || (right.pinnedAt ?? 0) - (left.pinnedAt ?? 0) || right.activityAt - left.activityAt || left.id.localeCompare(right.id);
    });
}

export function botRemoteResourceFromSource(source: BotRemoteResourceSource): RemoteResource {
  const blocks: NonNullable<RemoteResource['blocks']> = [];
  if (source.description) blocks.push({ id: 'about', primitive: 'markdown', fallbackMarkdown: source.description });
  if (source.invitation) blocks.push({ id: 'invitation', primitive: 'status', fallbackMarkdown: '', data: { stage: source.invitation.stage } });
  return { ...botRemoteCollectionItemFromSource(source), ...(blocks.length ? { blocks } : {}) };
}
