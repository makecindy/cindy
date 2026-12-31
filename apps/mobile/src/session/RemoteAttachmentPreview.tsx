import { NativePreviewModal } from "./NativePreviewModal";
import { presentNativeInformationalAlert } from "./nativeInformationalAlert";
import { usePreviewChromeFrame } from "./usePreviewChromeFrame";
import type { MobileMessageGalleryImage } from "./messageGallery";
import { ImageLightbox, type ImageLightboxProps, type LightboxEntry } from "./ImageLightbox";
import { buildMediaPayload, type AudioAttachmentPhase } from "./messagePayload";
import {
  BotGroupTextAttachmentPreview,
  botGroupTextAttachmentPreviewKind,
} from "./BotGroupTextAttachmentPreview";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StatusBar,
  StyleSheet,
  View,
} from "react-native";
import {
  SafeAreaProvider,
  useSafeAreaInsets,
} from "react-native-safe-area-context";
import { File } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { useTranslation } from "react-i18next";
import { attachmentPreviewKind } from "@cindy/maker-shared/attachment-preview";
import { Text } from "@/components/AppText";
import { FileWarning } from "lucide-react-native";
import { attachmentFailureKey, attachmentRetryKey } from "./attachmentFailure";
import { mobileInteractionStyles } from "@/components/mobileInteractionStyles";
import { iconSize, iconStroke, radius, spacing, textStyles, useTheme } from "@/theme";
import {
  PreviewHeader,
  PreviewFooter,
} from "./PreviewChrome";
import { PdfDocumentPreview } from "./PdfDocumentPreview";
import { ModelDocumentPreview } from "./ModelDocumentPreview";
import { NativeVideoPlayer } from "./NativeVideoPlayer";
import { useVideoPreviewChrome } from "./useVideoPreviewChrome";
import { AudioAttachmentPlayer } from "./AudioAttachmentPlayer";
import { RemoteMediaPlayerWebView } from "./mediaPlayerWebView";
import type { MobileMediaPlayerStatus } from "./mediaPlayerWebViewHtml";
import { isIosUnplayableWebm } from "./videoCompat";
import { resolvedUrlKind } from "@/debug/fileDiagnostics";
import { mobileDebugLog } from "@/debug/mobileDebugLog";
import { downloadRemoteMediaShareTemp } from "./remoteMediaDiskCacheExpo";
import { nativeFileSave, safeSaveFileName } from "./nativeFileSave";
import { removeShareTempFile, saveMediaUrlToPhone } from "./saveFileToPhone";
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from "@/auth/authOwnerGeneration";

export interface ResolvedPreviewFile {
  url: string;
  mimeType?: string;
  size?: number;
  isAvailable?(): boolean;
  closeUnusedStream?(): void;
  protectLocalFile?(): () => void;
}

interface RemoteAttachmentProps {
  embedded?: boolean;
  name: string;
  mediaKind?: 'audio' | 'video';
  resolve(signal: AbortSignal, forceRefresh?: boolean, videoCompat?: import('@cindy/device-link').FilePeerVideoCompat): Promise<ResolvedPreviewFile>;
  resolveForShare?(signal: AbortSignal): Promise<ResolvedPreviewFile>;
  onAudioPhaseChange?: (phase: AudioAttachmentPhase) => void;
  onClose(): void;
}

export function attachmentDocumentPage(key: string, props: RemoteAttachmentProps): LightboxEntry {
  const kind = props.mediaKind ?? attachmentPreviewKind(props.name);
  return {
    key, title: props.name, url: 'document:' + key,
    video: kind === 'video',
    ownsHorizontalPan: kind === 'model' || kind === 'diagram' || kind === 'pdf' || kind === 'html',
    renderDocument: () => <RemoteAttachmentPreview {...props} embedded />,
  };
}

export interface GalleryAttachment extends Omit<RemoteAttachmentProps, 'onClose' | 'embedded' | 'mediaKind'> {
  id: string;
  mediaKind?: 'audio' | 'video' | 'image';
  mimeType?: string;
  image?: MobileMessageGalleryImage;
}

async function shareItem(uri: string, name: string, mimeType?: string) {
  const copy = await downloadRemoteMediaShareTemp(uri, mimeType ?? 'application/octet-stream', name);
  if (!copy) throw new Error('PREVIEW_DOWNLOAD_FAILED');
  try {
    await Sharing.shareAsync(copy, { mimeType });
  } finally {
    remove(copy);
  }
}

export function RemoteAttachmentGallery({ items, selectedId, annotation, imageOpen, onClose }: {
  items: readonly GalleryAttachment[];
  selectedId: string;
  annotation?: ImageLightboxProps['annotation'];
  imageOpen?: ImageLightboxProps['imageOpen'];
  onClose(): void;
}) {
  const only = items.length === 1 ? items[0] : undefined;
  if (only && only.id === selectedId) {
    const kind = only.mediaKind ?? attachmentPreviewKind(only.name, only.mimeType);
    if (kind !== 'image' && kind !== 'video')
      return <RemoteAttachmentPreview {...only} mediaKind={kind === 'audio' ? 'audio' : undefined} onClose={onClose} />;
  }
  const byUrl = new Map<string, GalleryAttachment>();
  const pages = items.map((item): LightboxEntry => {
    if (item.image) return item.image;
    const kind = item.mediaKind ?? attachmentPreviewKind(item.name, item.mimeType);
    if (kind !== 'image' && kind !== 'video') {
      return attachmentDocumentPage(item.id, { ...item, mediaKind: kind === 'audio' ? 'audio' : undefined, onClose });
    }
    const url = 'attachment:' + item.id;
    byUrl.set(url, item);
    return { key: item.id, title: item.name, url, payload: buildMediaPayload({
      kind, url, previewable: false, title: item.name, mimeType: item.mimeType,
    }, item.name) };
  });
  const initial = pages.find(page => page.key === selectedId);
  if (!initial) return null;
  const saveAvailable = !!nativeFileSave();
  return <ImageLightbox
    images={pages}
    annotation={annotation}
    imageOpen={imageOpen}
    initialImageKey={initial.key}
    initialUrl={initial.url}
    resolveOpaqueSource
    onResolveRemoteMedia={async (media, options) => {
      const item = byUrl.get(media.url);
      if (!item) throw new Error('MEDIA_SOURCE_MISSING');
      const result = await item.resolve(options?.signal ?? new AbortController().signal, options?.forceRefresh, media.videoCompat);
      return {
        ossKey: '', expiresAt: '', previewable: true, ...result,
        mimeType: result.mimeType ?? item.mimeType ?? 'application/octet-stream', size: result.size ?? 0,
      };
    }}
    onShareImage={async (media, uri, mimeType) => {
      const item = byUrl.get(media.url);
      await shareItem(uri, item?.name ?? media.title ?? initial.title, mimeType);
    }}
    onSaveFile={saveAvailable ? async (media, uri, mimeType, signal) => {
      const item = byUrl.get(media.url);
      await saveMediaUrlToPhone(uri, mimeType ?? item?.mimeType, item?.name ?? media.title ?? initial.title, signal);
    } : undefined}
    onClose={onClose}
  />;
}

export function RemoteAttachmentPreview(props: RemoteAttachmentProps) {
  const resolver = useRef(props.resolve);
  resolver.current = props.resolve;
  const requests = useRef(new Set<AbortController>());
  useEffect(
    () => () => {
      for (const request of requests.current) request.abort();
      requests.current.clear();
    },
    [],
  );
  const resolve = useCallback(async (signal?: AbortSignal, forceRefresh?: boolean) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    requests.current.add(controller);
    signal?.addEventListener("abort", abort);
    try {
      if (signal?.aborted) throw new Error("ABORTED");
      const result = await resolver.current(controller.signal, forceRefresh);
      if (controller.signal.aborted) {
        result.closeUnusedStream?.();
        throw new Error("ABORTED");
      }
      return result;
    } finally {
      requests.current.delete(controller);
      signal?.removeEventListener("abort", abort);
    }
  }, []);
  const textKind = props.mediaKind ? null : botGroupTextAttachmentPreviewKind(props.name);
  if (textKind)
    return (
      <BotGroupTextAttachmentPreview
        embedded={props.embedded}
        attachmentId={props.name}
        fileName={props.name}
        kind={textKind}
        deviceSource={props.name}
        resolveDeviceMedia={async (_, options) => ({
          ossKey: "",
          size: 0,
          expiresAt: "",
          previewable: true,
          mimeType: "application/octet-stream",
          ...(await resolve(options?.signal, options?.forceRefresh)),
        })}
        onClose={props.onClose}
      />
    );
  if (!props.embedded && !props.mediaKind && attachmentPreviewKind(props.name) === "image")
    return (
      <ImageLightbox
        resolveOpaqueSource
        images={[
          {
            key: props.name,
            title: props.name,
            url: props.name,
            payload: buildMediaPayload(
              { kind: "image", url: props.name, previewable: false },
              props.name,
            ),
          },
        ]}
        initialUrl={props.name}
        onResolveRemoteMedia={async (_, options) => ({
          ossKey: "",
          size: 0,
          expiresAt: "",
          previewable: true,
          mimeType: "application/octet-stream",
          ...(await resolve(options?.signal, options?.forceRefresh)),
        })}
        onShareImage={async (_image, uri, mimeType) => {
          await shareItem(uri, props.name, mimeType);
        }}
        onSaveFile={nativeFileSave() ? async (_image, uri, mimeType, signal) => {
          await saveMediaUrlToPhone(uri, mimeType, props.name, signal);
        } : undefined}
        onClose={props.onClose}
      />
    );
  if (props.embedded) return <RemoteAttachmentBody {...props} resolve={resolve} />;
  return (
    <NativePreviewModal
      visible
      animationType="slide"
      presentationStyle="fullScreen"
      supportedOrientations={['portrait', 'landscape']}
      onRequestClose={props.onClose}
    >
      <SafeAreaProvider>
        <RemoteAttachmentBody {...props} resolve={resolve} />
      </SafeAreaProvider>
    </NativePreviewModal>
  );
}

function RemoteAttachmentBody({
  name,
  mediaKind,
  resolve,
  resolveForShare,
  onAudioPhaseChange,
  onClose,
}: {
  name: string;
  mediaKind?: 'audio' | 'video';
  resolve(signal: AbortSignal, forceRefresh?: boolean, videoCompat?: import('@cindy/device-link').FilePeerVideoCompat): Promise<ResolvedPreviewFile>;
  resolveForShare?(signal: AbortSignal): Promise<ResolvedPreviewFile>;
  onAudioPhaseChange?: (phase: AudioAttachmentPhase) => void;
  onClose(): void;
}) {
  const { colors, mode } = useTheme();
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const chromeFrame = usePreviewChromeFrame();
  const shareAbort = useRef<AbortController | null>(null);
  const resolver = useRef(resolve);
  resolver.current = resolve;
  const shareResolver = useRef(resolveForShare);
  shareResolver.current = resolveForShare;
  const [file, setFile] = useState<ResolvedPreviewFile | null>(null);
  const [local, setLocal] = useState<string | null>(null);
  const [failure, setFailure] = useState<ReturnType<typeof attachmentFailureKey> | null>(null);
  const videoChrome = useVideoPreviewChrome();
  const [nativeFailed, setNativeFailed] = useState(false);
  const [webFailed, setWebFailed] = useState(false);
  const lastAudioPhase = useRef<AudioAttachmentPhase>('idle');
  const reportAudioPhase = useCallback((phase: AudioAttachmentPhase) => {
    if (lastAudioPhase.current === phase) return;
    lastAudioPhase.current = phase;
    onAudioPhaseChange?.(phase);
  }, [onAudioPhaseChange]);
  const handleAudioStatus = useCallback(({ state }: MobileMediaPlayerStatus) => {
    if (state === 'error') {
      reportAudioPhase('error');
    } else if (lastAudioPhase.current === 'loading' && (state === 'ready' || state === 'playing')) {
      reportAudioPhase('ready');
    }
  }, [reportAudioPhase]);
  const handleVideoWebStatus = useCallback(({ state }: MobileMediaPlayerStatus) => {
    if (state === 'error') setWebFailed(true);
  }, []);
  const [retry, setRetry] = useState(0);
  const refreshOnRetry = useRef(false);
  const videoRetriedRef = useRef(false);
  const [sharing, setSharing] = useState(false);
  const [saving, setSaving] = useState(false);
  const saveAvailable = !!nativeFileSave();
  const alive = useRef(true);
  const shareWork = useRef<Promise<void> | null>(null);
  const kind = mediaKind ?? attachmentPreviewKind(name, file?.mimeType);
  const reload = (forceRefresh = false) => {
    refreshOnRetry.current = forceRefresh;
    setFile(null);
    setFailure(null);
    setRetry((value) => value + 1);
  };
  useEffect(() => {
    alive.current = true;
    const abort = new AbortController();
    let owned: string | null = null;
    let releaseSource: (() => void) | undefined;
    setFile(null);
    setLocal(null);
    setFailure(null);
    setNativeFailed(false);
    setWebFailed(false);
    videoRetriedRef.current = false;
    reportAudioPhase('loading');
    if (mediaKind === 'audio') mobileDebugLog('debug', 'files', 'audio attachment fetch start', { retry: retry > 0 });
    void resolver
      .current(abort.signal, refreshOnRetry.current)
      .then(async (value) => {
        if (abort.signal.aborted) {
          value.closeUnusedStream?.();
          return;
        }
        releaseSource = value.protectLocalFile?.();
        setFile(value);
        if (mediaKind === 'audio') mobileDebugLog('debug', 'files', 'audio attachment source resolved', {
          source: resolvedUrlKind(value.url), mimeType: value.mimeType, size: value.size,
        });
        if (mediaKind || attachmentPreviewKind(name, value.mimeType) !== "model") return;
        owned = await downloadRemoteMediaShareTemp(
          value.url,
          value.mimeType ?? "application/octet-stream",
          name,
          abort.signal,
          undefined,
          { preview: true },
        );
        if (!owned) throw new Error("PREVIEW_DOWNLOAD_FAILED");
        if (abort.signal.aborted) {
          remove(owned);
          return;
        }
        setLocal(owned);
      })
      .catch((error: unknown) => {
        if (abort.signal.aborted) return;
        setFailure(attachmentFailureKey(error));
        reportAudioPhase('error');
        if (mediaKind === 'audio') mobileDebugLog('warn', 'files', 'audio attachment fetch failed', { retry: retry > 0 });
      });
    return () => {
      alive.current = false;
      abort.abort();
      shareAbort.current?.abort();
      if (lastAudioPhase.current === 'loading') reportAudioPhase('idle');
      void Promise.resolve(shareWork.current)
        .finally(() => {
          if (owned) remove(owned);
          releaseSource?.();
        })
        .catch(() => {});
    };
  }, [mediaKind, name, reportAudioPhase, retry]);
  const share = useCallback(() => {
    if (shareWork.current || !file) return;
    setSharing(true);
    const request = new AbortController();
    shareAbort.current = request;
    const work = (async () => {
      let uri = local;
      let stage: 'resolve' | 'download' | 'share' = 'resolve';
      let releaseShareSource: (() => void) | undefined;
      try {
        let shareTarget = file;
        const alreadyOriginalWebm = Boolean(file.mimeType && /^video\/webm(?:\s*;|$)/i.test(file.mimeType.trim()));
        if (shareResolver.current && !alreadyOriginalWebm) {
          shareTarget = await shareResolver.current(request.signal);
          releaseShareSource = shareTarget.protectLocalFile?.();
          uri = null;
        }
        stage = 'download';
        if (!uri)
          uri = await downloadRemoteMediaShareTemp(
            shareTarget.url,
            shareTarget.mimeType ?? "application/octet-stream",
            name,
            request.signal,
          );
        if (!uri) throw new Error("PREVIEW_DOWNLOAD_FAILED");
        stage = 'share';
        if (alive.current && !request.signal.aborted)
          await Sharing.shareAsync(uri, { mimeType: shareTarget.mimeType });
      } catch (error) {
        if (alive.current && !request.signal.aborted) {
          const key = stage === 'resolve' ? attachmentFailureKey(error)
            : stage === 'download' ? 'files.preview.downloadFailed' : 'files.browser.shareFailed';
          presentNativeInformationalAlert(t(key));
        }
      } finally {
        if (uri && uri !== local) remove(uri);
        releaseShareSource?.();
        if (alive.current) setSharing(false);
      }
    })();
    shareWork.current = work;
    void work.finally(() => {
      if (shareWork.current === work) shareWork.current = null;
    }).catch(() => {});
  }, [file, local, name, t]);
  const save = useCallback(() => {
    const saveMethod = nativeFileSave();
    if (shareWork.current || !file || !saveMethod) return;
    setSaving(true);
    const request = new AbortController();
    shareAbort.current = request;
    const owner = getMobileAuthOwner();
    const checkOwner = () => {
      if (owner.switching || !isMobileAuthOwnerCurrent(owner)) throw new Error('FILE_SAVE_CANCELLED');
    };
    const work = (async () => {
      let uri = local;
      let stage: 'resolve' | 'download' | 'save' = 'resolve';
      let releaseShareSource: (() => void) | undefined;
      try {
        checkOwner();
        let saveTarget = file;
        const alreadyOriginalWebm = Boolean(file.mimeType && /^video\/webm(?:\s*;|$)/i.test(file.mimeType.trim()));
        if (shareResolver.current && !alreadyOriginalWebm) {
          saveTarget = await shareResolver.current(request.signal);
          releaseShareSource = saveTarget.protectLocalFile?.();
          uri = null;
        }
        if (request.signal.aborted || !alive.current) return;
        checkOwner();
        stage = 'download';
        if (!uri) uri = await downloadRemoteMediaShareTemp(
          saveTarget.url,
          saveTarget.mimeType ?? 'application/octet-stream',
          safeSaveFileName(name),
          request.signal,
        );
        if (!uri) throw new Error('FILE_DOWNLOAD_FAILED');
        if (request.signal.aborted || !alive.current) return;
        checkOwner();
        stage = 'save';
        const mime = saveTarget.mimeType?.trim() || 'application/octet-stream';
        const outcome = await saveMethod(uri, safeSaveFileName(name), mime);
        if (outcome !== 'saved' && outcome !== 'cancelled') throw new Error('FILE_SAVE_FAILED');
      } catch (error) {
        if (alive.current && !request.signal.aborted
          && !(error instanceof Error && error.message === 'FILE_SAVE_CANCELLED')) {
          const key = stage === 'resolve' ? attachmentFailureKey(error)
            : stage === 'download' ? 'files.preview.downloadFailed' : 'files.preview.saveFailed';
          presentNativeInformationalAlert(t(key));
        }
      } finally {
        if (uri && uri !== local) removeShareTempFile(uri);
        releaseShareSource?.();
        if (alive.current) setSaving(false);
      }
    })();
    shareWork.current = work;
    void work.finally(() => {
      if (shareWork.current === work) shareWork.current = null;
    }).catch(() => {});
  }, [file, local, name, t]);
  return (
    <View style={[styles.root, { backgroundColor: colors.surface }]}>
      {kind === 'audio' && Platform.OS === 'android' ? (
        <StatusBar barStyle={mode === 'dark' ? 'light-content' : 'dark-content'} />
      ) : null}
      <View
        style={[
          styles.root,
          {
            paddingTop: chromeFrame.documentContentTop,
            paddingBottom: insets.bottom,
            paddingLeft: insets.left,
            paddingRight: insets.right,
          },
        ]}
      >
        {kind === "audio" ? (
          <AudioAttachmentPlayer
            key={retry}
            name={name}
            source={file}
            readFailed={!!failure}
            failureText={failure ? t(failure) : undefined}
            onStatusChange={handleAudioStatus}
            onRetry={() => reload(true)}
          />
        ) : failure ? (
          <View style={styles.center}>
            <View style={[styles.symbol, { backgroundColor: colors.surfaceChip }]}>
              <FileWarning color={colors.textSecondary} size={iconSize.xl} strokeWidth={iconStroke.regular} />
            </View>
            <Text accessibilityRole="header" style={[textStyles.body, { color: colors.textPrimary }]}>
              {t("files.preview.readFailed")}
            </Text>
            <Text accessibilityLiveRegion="polite" style={[textStyles.footnote, styles.reason, { color: colors.textSecondary }]}>
              {t(failure)}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => reload(true)}
              style={({ pressed }) => [styles.retry, styles.primary, { backgroundColor: colors.cta }, pressed && mobileInteractionStyles.pressed]}
              testID="message.attachmentPreviewRetry"
            >
              <Text style={[textStyles.body, { color: colors.ctaText }]}>{t(attachmentRetryKey(failure))}</Text>
            </Pressable>
          </View>
        ) : !file ? (
          <View style={styles.center} testID="message.attachmentPreviewLoading">
            <ActivityIndicator color={colors.textSecondary} />
          </View>
        ) : kind === "pdf" ? (
          <PdfDocumentPreview uri={file.url} />
        ) : kind === "model" ? (
          local ? (
            <ModelDocumentPreview uri={local} name={name} />
          ) : (
            <View style={styles.center}>
              <ActivityIndicator color={colors.textSecondary} />
            </View>
          )
        ) : kind === "video" && webFailed ? (
          <View style={styles.center}>
            <Text style={[textStyles.body, { color: colors.textSecondary, textAlign: "center" }]}>
              {isIosUnplayableWebm(name, file.mimeType, Platform?.OS ?? "")
                ? t("files.preview.unsupportedVideoFormat")
                : t("files.preview.playbackFailed")}
            </Text>
            {isIosUnplayableWebm(name, file.mimeType, Platform?.OS ?? "") ? null : (
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  if (videoRetriedRef.current) {
                    reload(true);
                    return;
                  }
                  videoRetriedRef.current = true;
                  setNativeFailed(false);
                  setWebFailed(false);
                }}
                style={styles.retry}
                testID="message.attachmentPreviewRetry"
              >
                <Text style={[textStyles.body, { color: colors.textPrimary }]}>
                  {t("message.attachmentPreview.retry")}
                </Text>
              </Pressable>
            )}
          </View>
        ) : kind === "video" && !nativeFailed ? (
          <NativeVideoPlayer
            key={file.url}
            preview={videoChrome.preview}
            url={file.url}
            visible
            onError={() => setNativeFailed(true)}
            style={StyleSheet.absoluteFill}
          />
        ) : kind === "video" ? (
          <RemoteMediaPlayerWebView
            kind={kind}
            url={file.url}
            mimeType={file.mimeType && /^(?:audio|video)\//i.test(file.mimeType) ? file.mimeType : undefined}
            onStatusChange={handleVideoWebStatus}
            title={name}
            style={styles.root}
          />
        ) : (
          <View style={styles.center}>
            <Text style={[textStyles.body, styles.reason, { color: colors.textSecondary }]}>
              {t("files.preview.unsupportedType")}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("files.preview.a11yExportShareFile")}
              accessibilityState={{ busy: sharing, disabled: sharing || saving }}
              disabled={sharing || saving}
              onPress={share}
              style={({ pressed }) => [styles.retry, styles.primary, { backgroundColor: colors.cta }, pressed && mobileInteractionStyles.pressed]}
              testID="message.attachmentPreviewShare"
            >
              {sharing ? <ActivityIndicator color={colors.ctaText} /> : (
                <Text style={[textStyles.body, { color: colors.ctaText }]}>{t("files.preview.exportShare")}</Text>
              )}
            </Pressable>
            {saveAvailable ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("files.preview.saveToPhone")}
                accessibilityState={{ busy: saving, disabled: sharing || saving }}
                disabled={sharing || saving}
                onPress={save}
                style={({ pressed }) => [styles.retry, styles.primary, { backgroundColor: colors.cta }, pressed && mobileInteractionStyles.pressed]}
                testID="message.attachmentPreviewSave"
              >
                {saving ? <ActivityIndicator color={colors.ctaText} /> : (
                  <Text style={[textStyles.body, { color: colors.ctaText }]}>{t("files.preview.saveToPhone")}</Text>
                )}
              </Pressable>
            ) : null}
          </View>
        )}
      </View>
      <PreviewFooter />
      {videoChrome.visible || sharing || saving ? <PreviewHeader quickShare
        onMenuOpenChange={videoChrome.onMenuOpenChange}
        name={name}
        showTitle={kind !== "audio"}
        detail={file?.mimeType}
        onClose={onClose}
        actions={[
          ...(saveAvailable ? [{
            key: "save",
            label: t("files.preview.saveToPhone"),
            onPress: save,
            disabled: !file || sharing || saving,
          }] : []),
          {
            key: "share",
            label: t("message.attachmentPreview.share"),
            onPress: share,
            disabled: !file || sharing || saving,
          },
        ]}
      /> : null}
    </View>
  );
}

function remove(uri: string) {
  try {
    const file = new File(uri);
    if (file.exists) file.delete();
  } catch {
  }
}
const styles = StyleSheet.create({
  root: { flex: 1 },
  center: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    padding: spacing.lg,
    gap: spacing.md,
  },
  symbol: { width: 56, height: 56, borderRadius: radius.pill, alignItems: "center", justifyContent: "center" },
  reason: { textAlign: "center", maxWidth: 320 },
  primary: { borderRadius: radius.pill, minWidth: 124, alignItems: "center", marginTop: spacing.md },
  retry: {
    minHeight: 48,
    paddingHorizontal: spacing.lg,
    justifyContent: "center",
  },
});
