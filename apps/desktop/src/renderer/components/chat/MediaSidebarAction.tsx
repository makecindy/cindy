import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { previewSourceName } from '@cindy/maker-shared/attachment-preview';
import { useSidebarTargetSessionId } from '@/features/cc-agent/embeddedSessionNavigation';
import { isSidebarMediaSource, type SidebarMediaPreview } from '../../../shared/sidebarMediaPreview';
import { useChatSessionFile } from './ChatSessionFileContext';
import { SidebarPreviewAction } from './SidebarPreviewAction';

const fallbackNames = {
  image: 'attachmentPreview.image',
  video: 'attachmentPreview.video',
  audio: 'chat.media.audioUntitled',
  model: 'chat.media.modelPreviewAlt',
} as const;

const inlineImage = /^data:image\/(png|jpeg|gif|webp);base64,/i;

export function canOpenMediaInSidebar({
  kind,
  src,
  resolveSrc,
}: {
  kind: SidebarMediaPreview['kind'];
  src?: string;
  resolveSrc?: () => Promise<string | undefined>;
}): boolean {
  const canResolveImage = kind === 'image' && (Boolean(resolveSrc) || inlineImage.test(src ?? ''));
  return canResolveImage || Boolean(src && isSidebarMediaSource(src, kind));
}

export async function openMediaInSidebar({
  target,
  kind,
  src,
  filename,
  time,
  poster,
  resolveSrc,
  isCurrent,
  fallbackName,
}: {
  target: string;
  kind: SidebarMediaPreview['kind'];
  src?: string;
  filename?: string;
  time?: number;
  poster?: string;
  resolveSrc?: () => Promise<string | undefined>;
  isCurrent: () => boolean;
  fallbackName: string;
}): Promise<boolean | undefined> {
  let source = resolveSrc ? await resolveSrc() : src;
  if (!source || !isCurrent()) return undefined;
  if (kind === 'image' && inlineImage.test(source)) {
    source = (await window.electronAPI.cacheMediaForSession({ sessionId: target, url: source })).url;
  }
  const { openMediaPreview } = await import('@/features/right-sidebar/lib/openMediaPreview');
  if (!isCurrent()) return undefined;
  const name = filename || previewSourceName(source, fallbackName);
  const validPoster = kind === 'model' && poster && isSidebarMediaSource(poster, 'image') ? poster : undefined;
  return openMediaPreview(target, {
    kind,
    src: source,
    name: name.slice(0, 256),
    ...(time === undefined ? {} : { time }),
    ...(validPoster ? { poster: validPoster } : {}),
  });
}

export function mediaSidebarFallbackKey(kind: SidebarMediaPreview['kind']) {
  return fallbackNames[kind];
}

interface MediaSidebarActionProps {
  kind: SidebarMediaPreview['kind'];
  src?: string;
  filename?: string;
  poster?: string;
  sessionId?: string;
  mediaRef?: RefObject<HTMLMediaElement | null>;
  resolveSrc?: () => Promise<string | undefined>;
  onOpened?: () => void;
  menuItem?: boolean;
}

export function MediaSidebarAction({
  kind, src, filename, poster, sessionId, mediaRef, resolveSrc, onOpened, menuItem,
}: MediaSidebarActionProps) {
  const { t } = useTranslation();
  const file = useChatSessionFile();
  const target = useSidebarTargetSessionId(file.disableFileSidebar ? undefined : sessionId ?? file.sessionId);
  if (!target || !canOpenMediaInSidebar({ kind, src, resolveSrc })) return null;

  const open = async (isCurrent: () => boolean) => {
    const media = mediaRef?.current;
    media?.pause();
    return openMediaInSidebar({
      target,
      kind,
      src,
      filename,
      poster,
      time: media?.currentTime,
      resolveSrc,
      isCurrent,
      fallbackName: t(fallbackNames[kind]),
    });
  };

  return <SidebarPreviewAction menuItem={menuItem} open={open} onOpened={onOpened} />;
}
