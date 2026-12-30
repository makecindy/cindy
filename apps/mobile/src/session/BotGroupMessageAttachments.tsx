import { useAuth } from "@/auth/AuthContext";
import {
  chatServerMediaCacheKey,
  chatServerMediaDiskCacheKey,
  chatServerMediaRoomEpoch,
  invalidateCachedServerMedia,
  peekCachedServerMedia,
  resolveChatServerMediaOwner,
  setCachedServerMedia,
  subscribeChatServerMediaInvalidation,
} from "@/chat/chatServerMediaCache";
import type { ChatServerMedia, ResolveChatServerMedia } from "@/chat/chatServerClient";
import { RemoteAttachmentGallery, type GalleryAttachment } from "./RemoteAttachmentPreview";
import { startMessageMediaOpen, type MessageImageOpen } from "./messageImageOpen";
import { presentNativeInformationalAlert } from "./nativeInformationalAlert";
import { Text } from "@/components/AppText";
import { spacing, textStyles, useTheme } from "@/theme";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Platform,
  StyleSheet,
  View,
  useWindowDimensions,
} from "react-native";
import { useTranslation } from "react-i18next";
import type { BotGroupAttachment } from "@cindy/maker-shared/botGroupChat";
import { videoCompatForPlatform } from "./videoCompat";
import { attachmentPreviewKind } from "@cindy/maker-shared/attachment-preview";
import {
  MessageListVisibilityContext,
  useMessageListItemVisible,
} from "./messageListVisibility";
import { AttachmentStrip } from "./MessageRenderer";
import { buildMessageContentLayout } from "./messageContentLayout";
import type { MobileMessageGalleryImage } from "./messageGallery";
import type { NormalizedAttachment } from "./messageNormalize";
import {
  buildAttachmentPayload,
  isPayloadDirectPreviewableUrl,
} from "./messagePayload";
import { isDesktopLocalMediaUrl, type ResolveRemoteMediaFn } from "./remoteMedia";

function hasLocalPreview(attachment: BotGroupAttachment): boolean {
  return !!attachment.url && (attachment.url.startsWith("file://") || attachment.url.startsWith("data:image/"));
}

function isLocalOutboxAttachment(attachment: BotGroupAttachment): boolean {
  return attachment.id.startsWith("pending:") || hasLocalPreview(attachment);
}

export function botGroupAttachmentForDisplay(
  attachment: BotGroupAttachment,
  cacheKey?: string,
): NormalizedAttachment {
  return attachment.category === "image" && attachment.url
    ? {
        kind: "image",
        name: attachment.name,
        uri: attachment.url,
        ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
        ...(cacheKey ? { cacheKey } : {}),
        previewable: attachment.url.startsWith("file://") || isPayloadDirectPreviewableUrl(attachment.url),
      }
    : {
        kind: "file",
        name: attachment.name,
        ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
        previewable: false,
      };
}

export function botGroupAttachmentGallery(
  messageId: string,
  attachments: readonly NormalizedAttachment[],
): MobileMessageGalleryImage[] {
  return attachments.flatMap((attachment, index) => {
    if (attachment.kind !== "image") return [];
    const payload = buildAttachmentPayload(attachment);
    return payload.kind === "media"
      ? [
          {
            key: `${messageId}:attachment:${index}`,
            title: attachment.name,
            url: payload.media.url,
            payload,
            groupKey: messageId,
          },
        ]
      : [];
  });
}

export function BotGroupMessageAttachments({
  messageId,
  roomId,
  historyRevision,
  attachments,
  align,
  onResolveRemoteMedia,
  resolveServerMedia,
  previewServerImages = true,
  openRequest,
}: {
  messageId: string;
  roomId?: string;
  historyRevision?: string;
  attachments: readonly BotGroupAttachment[];
  align: "left" | "right";
  onResolveRemoteMedia: ResolveRemoteMediaFn;
  resolveServerMedia?: ResolveChatServerMedia;
  previewServerImages?: boolean;
  openRequest?: { id: string; nonce: number } | null;
}) {
  const { t } = useTranslation();
  const { width } = useWindowDimensions();
  const auth = useAuth();
  const { accountGeneration } = auth;
  const mediaOwner = useMemo(
    () => resolveChatServerMediaOwner(auth.user?.id, accountGeneration),
    [auth.user?.id, accountGeneration],
  );
  const visibility = useContext(MessageListVisibilityContext);
  const rowVisible = useMessageListItemVisible(messageId);
  const previewVisible = previewServerImages && (!visibility || rowVisible);
  const layout = useMemo(
    () => buildMessageContentLayout({ screenWidth: width }),
    [width],
  );
  const runs = useMemo(
    () => botGroupAttachmentRuns(attachments),
    [attachments],
  );
  const [deviceFile, setDeviceFile] = useState<BotGroupAttachment | null>(null);
  const lastHandledOpenNonce = useRef<number | null>(null);
  useEffect(() => {
    if (resolveServerMedia || !openRequest || openRequest.nonce === lastHandledOpenNonce.current) return;
    lastHandledOpenNonce.current = openRequest.nonce;
    const target = attachments.find((item) => item.id === openRequest.id);
    if (!target) return;
    if (target.state) {
      presentNativeInformationalAlert(
        target.name,
        t(target.state === "loading" ? "groupChat.files.loading" : "groupChat.files.unavailable"),
      );
      return;
    }
    if (!target.url && !target.path) {
      presentNativeInformationalAlert(target.name, t("groupChat.files.onComputer"));
      return;
    }
    setDeviceFile(target);
  }, [attachments, openRequest, resolveServerMedia, t]);
  if (resolveServerMedia)
    return (
      <ServerAttachments
        key={`${accountGeneration}:${mediaOwner ?? ""}:${roomId ?? ""}:${historyRevision ?? ""}:${messageId}`}
        roomId={roomId}
        historyRevision={historyRevision}
        mediaOwner={mediaOwner}
        runs={runs}
        visible={previewVisible}
        previewServerImages={previewServerImages}
        align={align}
        layout={layout}
        resolve={resolveServerMedia}
        openRequest={openRequest}
      />
    );
  const readyAttachments = attachments.filter(
    (attachment) => !attachment.state,
  );
  const openDeviceFile = (attachment: BotGroupAttachment | undefined) => {
    if (!attachment) return;
    if (!attachment.url && !attachment.path) {
      presentNativeInformationalAlert(attachment.name, t("groupChat.files.onComputer"));
      return;
    }
    setDeviceFile(attachment);
  };
  return (
    <>
      {runs.map((run, index) =>
        run.kind === "pending" ? (
          <PendingAttachment
            key={run.attachment.id}
            attachment={run.attachment}
            align={align}
            layout={layout}
          />
        ) : (
          <AttachmentStrip
            key={index === 0 ? messageId : `${messageId}:${index}`}
            attachments={run.attachments.map((item) =>
              botGroupAttachmentForDisplay(item),
            )}
            messageKey={index === 0 ? messageId : `${messageId}:${index}`}
            align={align}
            layout={layout}
            onOpenImage={(index) => openDeviceFile(run.attachments[index])}
            onOpenFile={(index) => openDeviceFile(run.attachments[index])}
            onResolveRemoteMedia={onResolveRemoteMedia}
            usePreviewState={useState}
          />
        ),
      )}
      {deviceFile ? (
        <RemoteAttachmentGallery
          key={JSON.stringify([accountGeneration, roomId, messageId, deviceFile.id])}
          selectedId={deviceFile.id}
          items={readyAttachments.flatMap((item): GalleryAttachment[] => {
            const url = item.url || (item.path ? `xdt-file://open?path=${encodeURIComponent(item.path)}` : null);
            if (!url) return [];
            const kind = item.category === 'image' ? 'image' : attachmentPreviewKind(item.name, item.mimeType);
            const videoCompat = kind === 'video' ? videoCompatForPlatform(item.name, Platform.OS) : undefined;
            return [{
              id: item.id, name: item.name, mimeType: item.mimeType,
              mediaKind: kind === 'image' || kind === 'audio' || kind === 'video' ? kind : undefined,
              resolve: (signal, forceRefresh) => onResolveRemoteMedia({
                kind: kind === 'image' || kind === 'audio' || kind === 'video' ? kind : 'file',
                url, previewable: false, ...(videoCompat ? { videoCompat } : {}),
              }, { front: true, signal, ...(forceRefresh ? { forceRefresh } : {}) }),
              resolveForShare: kind === 'audio' && isDesktopLocalMediaUrl(url)
                ? signal => onResolveRemoteMedia({ kind: 'file', url, previewable: false }, { front: true, signal })
                : undefined,
            }];
          })}
          onClose={() => setDeviceFile(null)}
        />
      ) : null}
    </>
  );
}

export function botGroupAttachmentRuns(
  attachments: readonly BotGroupAttachment[],
): Array<
  | {
      kind: "ready";
      display: NormalizedAttachment["kind"];
      attachments: BotGroupAttachment[];
    }
  | {
      kind: "pending";
      attachment: BotGroupAttachment & {
        state: NonNullable<BotGroupAttachment["state"]>;
      };
    }
> {
  const runs: ReturnType<typeof botGroupAttachmentRuns> = [];
  for (const attachment of attachments) {
    const { state } = attachment;
    if (state) {
      runs.push({ kind: "pending", attachment: { ...attachment, state } });
      continue;
    }
    const display = botGroupAttachmentForDisplay(attachment).kind;
    const last = runs.at(-1);
    if (last?.kind === "ready" && last.display === display)
      last.attachments.push(attachment);
    else runs.push({ kind: "ready", display, attachments: [attachment] });
  }
  return runs;
}

function PendingAttachment({
  attachment,
  align,
  layout,
}: {
  attachment: BotGroupAttachment & {
    state: NonNullable<BotGroupAttachment["state"]>;
  };
  align: "left" | "right";
  layout: ReturnType<typeof buildMessageContentLayout>;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const loading = attachment.state === "loading";
  const status = t(
    loading ? "groupChat.files.loading" : "groupChat.files.unavailable",
  );
  return (
    <View
      accessibilityLabel={`${attachment.name}, ${status}`}
      style={{
        alignItems: align === "right" ? "flex-end" : "flex-start",
        gap: spacing.xs,
      }}
    >
      <AttachmentStrip
        attachments={[
          { kind: "file", name: attachment.name, previewable: false },
        ]}
        messageKey={attachment.id}
        align={align}
        layout={layout}
        onOpen={() => presentNativeInformationalAlert(attachment.name, status)}
        usePreviewState={useState}
      />
      <View
        style={{ flexDirection: "row", alignItems: "center", gap: spacing.xs }}
      >
        {loading ? (
          <ActivityIndicator size="small" color={colors.textTertiary} />
        ) : null}
        <Text style={[textStyles.caption, { color: colors.textTertiary }]}>
          {status}
        </Text>
      </View>
    </View>
  );
}

const CHAT_SERVER_THUMBNAIL_CACHE_SUFFIX = "~thumbnail";

function cacheDocumentPreview(name: string): boolean {
  const kind = attachmentPreviewKind(name);
  return !["file", "audio", "video", "image"].includes(kind);
}

async function cachedServerImage(baseKey: string): Promise<{ uri: string; thumbnail: boolean } | null> {
  const ExpoImage = await import("expo-image").then((m) => m.Image).catch(() => null);
  if (!ExpoImage) return null;
  for (const [key, thumbnail] of [[baseKey + CHAT_SERVER_THUMBNAIL_CACHE_SUFFIX, true], [baseKey, false]] as const) {
    const path = await Promise.resolve(ExpoImage.getCachePathAsync?.(key)).catch(() => null);
    if (path) return { uri: path.startsWith("file://") ? path : `file://${path}`, thumbnail };
  }
  return null;
}

type PreviewJob = {
  run(signal: AbortSignal): Promise<void>;
  controller: AbortController;
  active: boolean;
  finished: boolean;
};
const previewJobs: PreviewJob[] = [];
let activePreviews = 0;
function finishPreview(job: PreviewJob) {
  if (job.finished) return;
  job.finished = true;
  if (job.active) activePreviews--;
  else {
    const index = previewJobs.indexOf(job);
    if (index >= 0) previewJobs.splice(index, 1);
  }
  drainPreviews();
}
function authorizePreview(run: PreviewJob["run"]): () => void {
  const job: PreviewJob = {
    run,
    controller: new AbortController(),
    active: false,
    finished: false,
  };
  previewJobs.push(job);
  drainPreviews();
  return () => {
    if (job.finished) return;
    job.controller.abort();
    finishPreview(job);
  };
}
function drainPreviews() {
  while (activePreviews < 3 && previewJobs.length) {
    const job = previewJobs.shift()!;
    job.active = true;
    activePreviews++;
    void job.run(job.controller.signal).then(
      () => finishPreview(job),
      () => finishPreview(job),
    );
  }
}

function serverPreviewTarget(attachment: BotGroupAttachment): { id: string; imageOpen?: MessageImageOpen } {
  return {
    id: attachment.id,
    ...(attachment.category === "image" || attachmentPreviewKind(attachment.name, attachment.mimeType) === "image"
      ? { imageOpen: startMessageMediaOpen("image") }
      : {}),
  };
}

function ServerAttachments({
  roomId,
  historyRevision,
  mediaOwner,
  runs,
  visible,
  previewServerImages,
  align,
  layout,
  resolve,
  openRequest,
}: {
  roomId?: string;
  historyRevision?: string;
  mediaOwner: string | null;
  visible: boolean;
  previewServerImages: boolean;
  align: "left" | "right";
  runs: ReturnType<typeof botGroupAttachmentRuns>;
  layout: ReturnType<typeof buildMessageContentLayout>;
  resolve: ResolveChatServerMedia;
  openRequest?: { id: string; nonce: number } | null;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const canUseCache = previewServerImages && !!roomId && !!mediaOwner;
  const previewExpiresAtRef = useRef<Record<string, number>>({});
  const [previews, setPreviews] = useState<Record<string, ChatServerMedia>>(
    () => {
      if (!visible || !canUseCache || !roomId || !mediaOwner) return {};
      const initial: Record<string, ChatServerMedia> = {};
      for (const run of runs) {
        if (run.kind !== "ready") continue;
        for (const item of run.attachments) {
          if (isLocalOutboxAttachment(item)) continue;
          const cached = peekCachedServerMedia(
            mediaOwner,
            roomId,
            item.id,
            Date.now(),
            { allowExpiredImage: true, historyRevision },
          );
          if (cached) {
            initial[item.id] = cached.attachment;
            previewExpiresAtRef.current[item.id] = cached.expiresAtMs;
          }
        }
      }
      return initial;
    },
  );
  const failedPreviewIds = useRef(new Set<string>());
  const retriedPreviews = useRef(new Map<string, ChatServerMedia>());
  const originalPreviewIds = useRef(new Set<string>());
  const retryPreview = useRef<((id: string) => void) | null>(null);
  const [previewVersions, setPreviewVersions] = useState<
    Record<string, number>
  >({});
  const resolveRef = useRef(resolve);
  resolveRef.current = resolve;
  const previewsRef = useRef(previews);
  previewsRef.current = previews;
  const previewIds = JSON.stringify(
    runs.flatMap((run) =>
      run.kind === "ready"
        ? run.attachments.filter((item) => !isLocalOutboxAttachment(item)).map((item) => item.id)
        : [],
    ),
  );
  const imageIds = JSON.stringify(
    runs.flatMap((run) =>
      run.kind === "ready"
        ? run.attachments
            .filter((item) => item.category === "image" && !isLocalOutboxAttachment(item))
            .map((item) => item.id)
        : [],
    ),
  );
  useEffect(() => {
    if (!canUseCache || !roomId) return;
    return subscribeChatServerMediaInvalidation((invalidatedRoomId) => {
      if (invalidatedRoomId !== null && invalidatedRoomId !== roomId) return;
      previewExpiresAtRef.current = {};
      originalPreviewIds.current.clear();
      failedPreviewIds.current.clear();
      retriedPreviews.current.clear();
      previewsRef.current = {};
      setPreviews({});
    });
  }, [canUseCache, roomId]);
  useEffect(() => {
    let cancelled = false;
    if (!visible) return;
    const cancelJobs: Array<() => void> = [];
    const roomEpoch = canUseCache && roomId ? chatServerMediaRoomEpoch(roomId) : undefined;
    const current = () => !cancelled
      && (!roomId || roomEpoch === undefined || chatServerMediaRoomEpoch(roomId) === roomEpoch);
    const schedule = (id: string) => {
      cancelJobs.push(
        authorizePreview(async (signal) => {
          const refreshing = failedPreviewIds.current.has(id);
          const expiresAt = previewExpiresAtRef.current[id];
          const expired = expiresAt !== undefined && Date.now() >= expiresAt;
          if (
            !current() ||
            (previewsRef.current[id] && !refreshing && !expired)
          )
            return;
          const previousPreview = previewsRef.current[id];
          try {
            const value = await resolveRef.current(id, signal,
              originalPreviewIds.current.has(id) ? undefined : { thumbnail: true });
            const preview =
              value.category === "image" ? value : { ...value, url: null };
            if (
              current() &&
              !signal.aborted &&
              previewsRef.current[id] === previousPreview
            ) {
              if (canUseCache && roomId && mediaOwner) {
                const nextExpiresAt = setCachedServerMedia(
                  mediaOwner,
                  roomId,
                  preview,
                  Date.now(),
                  historyRevision,
                );
                if (nextExpiresAt !== null) {
                  previewExpiresAtRef.current[id] = nextExpiresAt;
                } else {
                  delete previewExpiresAtRef.current[id];
                }
              }
              previewsRef.current = { ...previewsRef.current, [id]: preview };
              setPreviews(previewsRef.current);
              failedPreviewIds.current.delete(id);
              if (previousPreview && retriedPreviews.current.get(id) === previousPreview)
                setPreviewVersions((versions) => ({
                  ...versions,
                  [id]: (versions[id] ?? 0) + 1,
                }));
            }
          } catch {
            if (current() && previewsRef.current[id] === previousPreview)
              failedPreviewIds.current.delete(id);
          }
        }),
      );
    };
    retryPreview.current = schedule;
    const hydrated: Record<string, ChatServerMedia> = {};
    let hydratedAny = false;
    const toSchedule: string[] = [];
    for (const id of JSON.parse(previewIds) as string[]) {
      const refreshing = failedPreviewIds.current.has(id);
      const expiresAt = previewExpiresAtRef.current[id];
      const expired = expiresAt !== undefined && Date.now() >= expiresAt;
      if (previewsRef.current[id] && !refreshing && !expired) continue;
      if (!refreshing && canUseCache && roomId && mediaOwner) {
        const cached = peekCachedServerMedia(
          mediaOwner,
          roomId,
          id,
          Date.now(),
          { allowExpiredImage: true, historyRevision },
        );
        if (cached) {
          previewExpiresAtRef.current[id] = cached.expiresAtMs;
          hydrated[id] = cached.attachment;
          hydratedAny = true;
          if (!cached.expired) continue;
        }
      }
      toSchedule.push(id);
    }
    if (hydratedAny) {
      previewsRef.current = { ...previewsRef.current, ...hydrated };
      setPreviews(previewsRef.current);
    }
    const images = new Set(JSON.parse(imageIds) as string[]);
    for (const id of toSchedule) {
      if (!images.has(id) || failedPreviewIds.current.has(id) || !canUseCache || !roomId || !mediaOwner) {
        schedule(id);
        continue;
      }
      const baseKey = chatServerMediaDiskCacheKey(mediaOwner, roomId, id, historyRevision);
      if (!baseKey) {
        schedule(id);
        continue;
      }
      const previousPreview = previewsRef.current[id];
      const item = runs.flatMap((run) => (run.kind === "ready" ? run.attachments : [])).find((a) => a.id === id);
      void cachedServerImage(baseKey).then((local) => {
        if (!current() || previewsRef.current[id] !== previousPreview || failedPreviewIds.current.has(id)) return;
        if (!local || !item || chatServerMediaDiskCacheKey(mediaOwner, roomId, id, historyRevision) !== baseKey) {
          schedule(id);
          return;
        }
        previewExpiresAtRef.current[id] = Number.POSITIVE_INFINITY;
        previewsRef.current = {
          ...previewsRef.current,
          [id]: { ...item, url: local.uri, ...(local.thumbnail ? { thumbnail: true as const } : {}) },
        };
        setPreviews(previewsRef.current);
      });
    }
    return () => {
      cancelled = true;
      retryPreview.current = null;
      cancelJobs.forEach((cancel) => cancel());
    };
  }, [previewIds, imageIds, visible, canUseCache, roomId, mediaOwner, historyRevision]);
  const displayRuns = botGroupAttachmentRuns(
    runs.flatMap((run): BotGroupAttachment[] =>
      run.kind === "pending"
        ? [run.attachment]
        : run.attachments.map(
            (item) =>
              previews[item.id] ??
              (isLocalOutboxAttachment(item) ? item : { ...item, url: null }),
          ),
    ),
  );
  const localAttachmentIds = new Set(
    runs.flatMap((run) =>
      run.kind === "ready"
        ? run.attachments.filter(isLocalOutboxAttachment).map((item) => item.id)
        : [],
    ),
  );
  const [filePreview, setFilePreview] = useState<{ id: string; imageOpen?: MessageImageOpen } | null>(null);
  const readyAttachments = runs.flatMap((run) =>
    run.kind === "ready" ? run.attachments : [],
  );
  const lastHandledOpenNonce = useRef<number | null>(null);
  const openAttachment = useCallback((attachment: BotGroupAttachment) => {
    if (isLocalOutboxAttachment(attachment) && !hasLocalPreview(attachment)) return;
    setFilePreview(serverPreviewTarget(attachment));
  }, []);
  useEffect(() => {
    if (!openRequest || openRequest.nonce === lastHandledOpenNonce.current) return;
    lastHandledOpenNonce.current = openRequest.nonce;
    const ready = readyAttachments.find((item) => item.id === openRequest.id);
    if (ready) {
      openAttachment(ready);
      return;
    }
    const pending = runs.find(
      (run): run is Extract<ReturnType<typeof botGroupAttachmentRuns>[number], { kind: "pending" }> =>
        run.kind === "pending" && run.attachment.id === openRequest.id,
    );
    if (pending) {
      presentNativeInformationalAlert(
        pending.attachment.name,
        t(pending.attachment.state === "loading" ? "groupChat.files.loading" : "groupChat.files.unavailable"),
      );
    }
  }, [openRequest, readyAttachments, runs, t, openAttachment]);
  const open = (id: string) => {
    const attachment = readyAttachments.find((item) => item.id === id);
    if (attachment) openAttachment(attachment);
  };
  const resolveFile = async (id: string, signal: AbortSignal) => {
    const value = await resolve(id, signal);
    if (signal.aborted) throw new Error("ABORTED");
    const url = new URL(value.url ?? "");
    if (value.id !== id || url.protocol !== "https:" || url.username || url.password)
      throw new Error("ATTACHMENT_PREVIEW_URL_INVALID");
    return { ...value, url: url.href };
  };
  const localFile = async (id: string, value: ChatServerMedia & { url: string }, signal: AbortSignal) => {
    const source = canUseCache && roomId && mediaOwner
      ? chatServerMediaDiskCacheKey(mediaOwner, roomId, id, historyRevision)
      : undefined;
    if (!source || !roomId || !mediaOwner) return value;
    const copy = await import("@/chat/chatServerFileCache")
      .then(({ readChatServerFile }) => readChatServerFile(source, value,
        () => chatServerMediaDiskCacheKey(mediaOwner, roomId, id, historyRevision) === source, signal))
      .catch(() => null);
    if (signal.aborted) throw new Error("ABORTED");
    return copy ?? value;
  };
  return (
    <>
      {displayRuns.map((run) =>
        run.kind === "pending" ? (
          <PendingAttachment
            key={run.attachment.id}
            attachment={run.attachment}
            align={align}
            layout={layout}
          />
        ) : (
          <View key={run.attachments[0]!.id} style={styles.serverAttachment}>
            <AttachmentStrip
              attachments={run.attachments.map((item) =>
                botGroupAttachmentForDisplay(
                  item,
                  canUseCache &&
                    roomId &&
                    mediaOwner &&
                    item.category === "image" &&
                    item.url &&
                    !localAttachmentIds.has(item.id)
                    ? (chatServerMediaDiskCacheKey(mediaOwner, roomId, item.id, historyRevision)
                      ?? chatServerMediaCacheKey(mediaOwner, roomId, item.id))
                      + (previews[item.id]?.thumbnail ? CHAT_SERVER_THUMBNAIL_CACHE_SUFFIX : "")
                    : undefined,
                ),
              )}
              resolveImageQrOriginal={run.attachments.some(item => previews[item.id]?.thumbnail)
                ? async (index, signal) => {
                    const item = run.attachments[index];
                    if (!item?.url || !previews[item.id]?.thumbnail || localAttachmentIds.has(item.id)) return item?.url ?? null;
                    const original = await resolveFile(item.id, signal);
                    return (await localFile(item.id, original, signal)).url;
                  }
                : undefined}
              imageReloadKeys={run.attachments.map(
                (item) => previewVersions[item.id] ?? 0,
              )}
              messageKey={run.attachments[0]!.id}
              align={align}
              layout={layout}
              onOpenImage={(index) => {
                const attachment = run.attachments[index];
                if (attachment) open(attachment.id);
              }}
              onImageError={(index) => {
                const attachment = run.attachments[index];
                if (!attachment) return;
                const currentPreview = previewsRef.current[attachment.id];
                if (!currentPreview || currentPreview.url !== attachment.url) return;
                const previousFailure = retriedPreviews.current.get(attachment.id);
                if (previousFailure === currentPreview) return;
                const wasLocal = currentPreview.url?.startsWith("file://");
                const useOriginal = !wasLocal && currentPreview.thumbnail
                  && !originalPreviewIds.current.has(attachment.id);
                if (previousFailure && !useOriginal) return;
                retriedPreviews.current.set(attachment.id, currentPreview);
                if (useOriginal || (wasLocal && !currentPreview.thumbnail)) {
                  originalPreviewIds.current.add(attachment.id);
                }
                if (canUseCache && roomId && mediaOwner) {
                  invalidateCachedServerMedia(
                    mediaOwner,
                    roomId,
                    attachment.id,
                  );
                }
                delete previewExpiresAtRef.current[attachment.id];
                failedPreviewIds.current.add(attachment.id);
                retryPreview.current?.(attachment.id);
              }}
              onOpenFile={(index) => {
                void open(run.attachments[index]!.id);
              }}
              usePreviewState={useState}
            />
          </View>
        ),
      )}
      {filePreview ? (
        <RemoteAttachmentGallery
          key={filePreview.id}
          selectedId={filePreview.id}
          imageOpen={filePreview.imageOpen}
          onClose={() => setFilePreview(null)}
          items={readyAttachments.map((item): GalleryAttachment => ({
            id: item.id, name: item.name, mimeType: item.mimeType,
            mediaKind: item.category === 'image' ? 'image' : undefined,
            resolveForShare: ["file", "audio"].includes(attachmentPreviewKind(item.name))
              ? async (signal) => {
                if (signal.aborted) throw new Error("ABORTED");
                if (!isLocalOutboxAttachment(item))
                  return localFile(item.id, await resolveFile(item.id, signal), signal);
                if (hasLocalPreview(item))
                  return { url: item.url!, mimeType: item.mimeType, size: item.size };
                throw new Error("ATTACHMENT_UNAVAILABLE");
              }
              : undefined,
            resolve: async (signal, forceRefresh) => {
              if (isLocalOutboxAttachment(item)) {
                if (signal.aborted) throw new Error("ABORTED");
                if (hasLocalPreview(item))
                  return { url: item.url!, mimeType: item.mimeType, size: item.size };
                throw new Error("ATTACHMENT_UNAVAILABLE");
              }
              const startEpoch =
                canUseCache && roomId ? chatServerMediaRoomEpoch(roomId) : 0;
              const value = await resolveFile(item.id, signal);
              const epochValid =
                !canUseCache ||
                !roomId ||
                chatServerMediaRoomEpoch(roomId) === startEpoch;
              const hadFailure =
                failedPreviewIds.current.has(item.id) ||
                retriedPreviews.current.has(item.id);
              const keepThumbnail =
                previewsRef.current[item.id]?.thumbnail === true && !hadFailure;
              if (previewServerImages && value.category === "image" && epochValid && !keepThumbnail) {
                if (canUseCache && roomId && mediaOwner) {
                  const nextExpiresAt = setCachedServerMedia(
                    mediaOwner,
                    roomId,
                    value,
                    Date.now(),
                    historyRevision,
                  );
                  if (nextExpiresAt !== null) {
                    previewExpiresAtRef.current[item.id] = nextExpiresAt;
                  } else {
                    delete previewExpiresAtRef.current[item.id];
                  }
                }
                previewsRef.current = {
                  ...previewsRef.current,
                  [item.id]: value,
                };
                setPreviews(previewsRef.current);
                failedPreviewIds.current.delete(item.id);
                retriedPreviews.current.delete(item.id);
                if (hadFailure) {
                  setPreviewVersions((versions) => ({
                    ...versions,
                    [item.id]: (versions[item.id] ?? 0) + 1,
                  }));
                }
              }
              return !forceRefresh && (value.category === "image" || cacheDocumentPreview(item.name))
                ? localFile(item.id, value, signal)
                : { url: value.url, mimeType: value.mimeType, size: value.size };
            },
          }))}
        />
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  serverAttachment: { alignSelf: "stretch" },
  busyLeft: { alignSelf: "flex-start" },
  busyRight: { alignSelf: "flex-end" },
});
