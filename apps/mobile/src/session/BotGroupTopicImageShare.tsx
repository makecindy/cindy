import { useEffect, useMemo, useRef, useState } from 'react';
import { Image, useWindowDimensions } from 'react-native';
import { presentNativeInformationalAlert } from './nativeInformationalAlert';
import { useTranslation } from 'react-i18next';
import type { BotGroupAttachment, BotGroupMemberView, BotGroupMessageView } from '@cindy/maker-shared/botGroupChat';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { useUserBubbleAppearance } from '@/theme/userBubblePreference';
import { useTheme } from '@/theme';
import { ShareSelectionBar } from './ShareSelectionBar';
import { ConversationShareSvg, type ConversationShareSvgHandle } from './ConversationShareSvg';
import {
  buildConversationShareContentWidth,
  type ConversationShareAuthor,
  type ConversationShareAvatarPreset,
  type ConversationShareMessage,
  type ConversationShareWebViewColors,
} from './conversationShareWebViewHtml';
import { prepareConversationShareImages } from './conversationShareImages';
import { cleanupConversationSharePngTemps, deleteConversationSharePngTemp, writeConversationSharePngTemp } from './ConversationShareWebView';
import { withDownloadedRemoteMediaFile } from './remoteMediaDiskCacheExpo';
import { shareSelectionStore, useShareSelectionActive } from './shareSelectionStore';
import { groupShareSpeaker } from '@cindy/maker-shared/botGroupPresentation';
import type { BotGroupIdentity } from './BotGroupAvatars';

const AVATAR_PRESET_BY_SENTINEL: Readonly<Record<string, ConversationShareAvatarPreset>> = {
  'cindy://avatar/preset/cindy': 'cindy',
  'cindy://avatar/preset/dash': 'dash',
  'cindy://avatar/preset/lizi': 'lizi',
};
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;

function detectImageMimeFromBase64(data: string): string {
  if (data.startsWith('/9j/')) return 'image/jpeg';
  if (data.startsWith('R0lGOD')) return 'image/gif';
  if (data.startsWith('UklGR')) return 'image/webp';
  return 'image/png';
}

function isPublicHttpsUrl(value: string | null | undefined): value is string {
  if (!value || !value.startsWith('https://')) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function resolveGroupShareAuthor(
  message: Pick<BotGroupMessageView, 'authorKind' | 'authorBotId' | 'authorName' | 'maskAttribution'>,
  isSelf: boolean,
  member: BotGroupMemberView | undefined,
  identityFor?: (botId: string, fallbackName?: string, member?: Pick<BotGroupMemberView, 'name' | 'avatar' | 'avatarColor' | 'avatarUrl'>) => BotGroupIdentity,
): ConversationShareAuthor {
  const speaker = groupShareSpeaker(message, member);
  if (message.maskAttribution) {
    const maskSelf = message.maskAttribution.self;
    const maskName = speaker.name;
    const maskUri = isPublicHttpsUrl(maskSelf.avatarUrl) ? maskSelf.avatarUrl : undefined;
    return {
      key: `${isSelf ? 'self:' : ''}mask:${maskSelf.id}:${message.maskAttribution.companion.id}`,
      name: maskName,
      isBuddy: speaker.isBuddy,
      ...(maskUri ? { avatarUri: maskUri } : {}),
      avatarText: Array.from(maskName)[0] || '?',
    };
  }
  const displayName = speaker.name;
  const identity = identityFor ? identityFor(member?.botId ?? message.authorBotId ?? '', displayName, member) : undefined;
  const rawAvatarValue = (identity?.avatar?.value ?? member?.avatar ?? '').trim();
  const avatarPreset = AVATAR_PRESET_BY_SENTINEL[rawAvatarValue.toLowerCase()];
  const avatarUri = [identity?.avatarUrl, member?.avatarUrl, rawAvatarValue].find(isPublicHttpsUrl);
  const emoji = !avatarUri && !avatarPreset && identity?.avatar?.kind === 'emoji' && rawAvatarValue ? rawAvatarValue : '';
  const fallbackText = emoji || identity?.avatar?.fallbackText || Array.from(displayName)[0] || '?';
  return {
    key: isSelf
      ? `self:${message.authorBotId || member?.botId || displayName}`
      : `${message.authorKind}:${message.authorBotId || member?.botId || displayName}`,
    name: displayName,
    isBuddy: speaker.isBuddy,
    ...(avatarUri ? { avatarUri } : avatarPreset ? { avatarPreset } : {}),
    avatarText: fallbackText,
  };
}

export function BotGroupTopicImageShare({ messages, allIds, members = [], identityFor, resolveMedia, selectionScope, onBusyChange }: {
  messages: BotGroupMessageView[]; allIds: string[];
  members?: readonly BotGroupMemberView[];
  identityFor?: (botId: string, fallbackName?: string, member?: Pick<BotGroupMemberView, 'name' | 'avatar' | 'avatarColor' | 'avatarUrl'>) => BotGroupIdentity;
  selectionScope: string; onBusyChange(busy: boolean): void;
  resolveMedia?: (id: string, signal?: AbortSignal) => Promise<BotGroupAttachment>;
}) {
  const { t } = useTranslation(); const { colors, mode } = useTheme(); const dimensions = useWindowDimensions();
  const { colors: ownUserBubble } = useUserBubbleAppearance();
  const [busy, setBusy] = useState(false);
  const [prepared, setPrepared] = useState<{ messages: ConversationShareMessage[]; width: number } | null>(null);
  const selectionActive = useShareSelectionActive(selectionScope);
  const svg = useRef<ConversationShareSvgHandle>(null);
  const job = useRef<{ controller: AbortController; owner: ReturnType<typeof getMobileAuthOwner>; handedOff: boolean } | null>(null);
  const signature = messages.map((message) => message.id).join('\0');
  const currentSignature = useRef(signature); currentSignature.current = signature;
  const stop = () => { job.current?.controller.abort(); job.current = null; };
  useEffect(() => stop, [selectionScope]);
  useEffect(() => { if (job.current?.handedOff) return; stop(); setBusy(false); setPrepared(null); }, [signature, selectionActive]);
  useEffect(() => { onBusyChange(busy); }, [busy, onBusyChange]);
  const palette = useMemo<ConversationShareWebViewColors>(() => ({ background: colors.surface, ownUserBubble, border: colors.border,
    codeSurface: colors.chatCodeSurface, inlineCode: colors.chatInlineCodeText, surfaceChip: colors.surfaceChip, surfaceElevated: colors.surfaceElevated,
    textPrimary: colors.textPrimary, textSecondary: colors.textSecondary, textTertiary: colors.textTertiary, dark: mode === 'dark',
    syntax: { comment: colors.syntaxComment, function: colors.syntaxFunction, keyword: colors.syntaxKeyword,
      number: colors.syntaxNumber, property: colors.syntaxProperty, string: colors.syntaxString },
  }), [colors, mode, ownUserBubble]);
  const start = async () => {
    if (job.current || !messages.length || !shareSelectionStore.isActive(selectionScope)) return;
    const active = { controller: new AbortController(), owner: getMobileAuthOwner(), handedOff: false }; job.current = active; setBusy(true);
    const valid = () => job.current === active && !active.controller.signal.aborted && isMobileAuthOwnerCurrent(active.owner)
      && signature === currentSignature.current && shareSelectionStore.isActive(selectionScope);
    try {
      const authorized = new Map<string, BotGroupAttachment>();
      const publicAvatars = new Set<string>();
      const projected: ConversationShareMessage[] = [];
      const memberById = new Map(members.map(member => [member.botId, member]));
      const selfMember = members.find(member => member.isSelf);
      for (const message of messages) {
        if (!valid()) return;
        const source = message.threadShare;
        if (message.deleted || source && source.status !== 'available') continue;
        const attachments = [];
        const resolved = [...(source?.attachments ?? message.attachments ?? [])];
        if (resolveMedia && resolved.length) {
          let next = 0;
          await Promise.all(Array.from({ length: Math.min(3, resolved.length) }, async () => {
            while (valid() && next < resolved.length) {
              const index = next++;
              resolved[index] = await resolveMedia(resolved[index].id, active.controller.signal);
            }
          }));
          if (!valid()) return;
        }
        for (const media of resolved) {
          const image = media.mimeType.startsWith('image/');
          if (image && resolveMedia && media.url) authorized.set(media.url, media);
          attachments.push({ kind: image ? 'image' as const : 'file' as const, name: media.name,
            ...(image && resolveMedia && media.url ? { uri: media.url } : {}) });
        }
        const forwarded = source && !source.sharedByAuthor ? source : undefined;
        const speaker = forwarded ?? message;
        const member = speaker.authorBotId ? memberById.get(speaker.authorBotId) : undefined;
        const isSelf = speaker.authorKind === 'user' && (forwarded ? member?.isSelf === true : message.isSelf !== false);
        const author = resolveGroupShareAuthor(speaker, isSelf, member ?? (isSelf ? selfMember : undefined), identityFor);
        if (author.avatarUri) publicAvatars.add(author.avatarUri);
        projected.push({
          clientId: message.id,
          kind: speaker.authorKind === 'bot' ? 'assistant' : 'user',
          ownUserBubble: isSelf,
          author,
          body: source?.content ?? message.content,
          attachments,
        });
      }
      const contentWidth = buildConversationShareContentWidth(dimensions);
      const result = await prepareConversationShareImages(projected, async url => {
        if (!valid()) return null;
        const media = authorized.get(url);
        if (media) {
          if (media.size <= 0 || media.size > 8 * 1024 * 1024) return null;
          return withDownloadedRemoteMediaFile(url, media.mimeType, 8 * 1024 * 1024, async file => {
            if (!valid()) return null;
            const size = await Image.getSize(file.uri);
            if (!valid()) return null;
            const data = await file.base64();
            return valid() ? { ...size, uri: `data:${media.mimeType};base64,${data}` } : null;
          }, active.controller.signal);
        }
        if (publicAvatars.has(url)) {
          try {
            return await withDownloadedRemoteMediaFile(url, 'image/png', MAX_AVATAR_BYTES, async file => {
              if (!valid()) return null;
              const size = await Image.getSize(file.uri);
              if (!valid()) return null;
              const data = await file.base64();
              const mime = detectImageMimeFromBase64(data);
              return valid() ? { ...size, uri: `data:${mime};base64,${data}` } : null;
            }, active.controller.signal);
          } catch {
            return null;
          }
        }
        return null;
      }, { allShareableIds: allIds, contentWidth }, valid);
      if (valid()) setPrepared({ messages: result, width: contentWidth });
    } catch {
      if (valid()) { stop(); setBusy(false); presentNativeInformationalAlert(t('session.screen.shareFailedTitle'), t('session.screen.shareImageFailed')); }
    }
  };
  useEffect(() => {
    const active = job.current;
    if (!prepared || !active) return;
    const valid = () => job.current === active && !active.controller.signal.aborted && isMobileAuthOwnerCurrent(active.owner)
      && (active.handedOff || signature === currentSignature.current && shareSelectionStore.isActive(selectionScope));
    void (async () => {
      let uri: string | null = null, shared = false;
      let restoreSelection: (() => boolean) | undefined;
      try {
        await cleanupConversationSharePngTemps(); if (!valid()) return;
        const image = await svg.current?.exportPng(); if (!valid() || !image) return;
        uri = await writeConversationSharePngTemp(image); if (!valid()) return;
        if (!uri) throw new Error('SHARE_EXPORT_FAILED');
        const sharing = await import('expo-sharing'); if (!valid()) return;
        active.handedOff = true;
        restoreSelection = shareSelectionStore.exitForShare();
        await sharing.shareAsync(uri, { mimeType: 'image/png' }); shared = true;
      } catch { if (valid() && (!restoreSelection || restoreSelection())) presentNativeInformationalAlert(t('session.screen.shareFailedTitle'), t('session.screen.shareImageFailed')); }
      finally { if (!shared && uri) await deleteConversationSharePngTemp(uri); if (valid()) { stop(); setBusy(false); setPrepared(null); } }
    })();
  }, [prepared]);
  return <>
    {selectionActive ? <ShareSelectionBar busy={busy} count={messages.length} onCancel={() => { stop(); shareSelectionStore.exit(); }} onShare={() => void start()} /> : null}
    {prepared ? <ConversationShareSvg ref={svg} allShareableIds={allIds} messages={prepared.messages} colors={palette} width={prepared.width} /> : null}
  </>;
}
