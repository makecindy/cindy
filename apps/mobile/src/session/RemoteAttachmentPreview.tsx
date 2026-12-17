import { NativePreviewModal } from "./NativePreviewModal";
import { presentNativeInformationalAlert } from "./nativeInformationalAlert";
import { usePreviewChromeFrame } from "./usePreviewChromeFrame";
import { ImageLightbox, type ImageLightboxProps } from "./ImageLightbox";
import { buildMediaPayload, type AudioAttachmentPhase } from "./messagePayload";
import {
  BotGroupTextAttachmentPreview,
  botGroupTextAttachmentPreviewKind,
} from "./BotGroupTextAttachmentPreview";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMessageHistoryActive } from "./messageHistoryActivity";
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
import { AudioAttachmentPlayer } from "./AudioAttachmentPlayer";
import { RemoteMediaPlayerWebView } from "./mediaPlayerWebView";
import type { MobileMediaPlayerStatus } from "./mediaPlayerWebViewHtml";
import { isIosUnplayableWebm } from "./videoCompat";
import { resolvedUrlKind } from "@/debug/fileDiagnostics";
import { mobileDebugLog } from "@/debug/mobileDebugLog";
import { downloadRemoteMediaShareTemp } from "./remoteMediaDiskCacheExpo";

export interface ResolvedPreviewFile {
  url: string;
  mimeType?: string;
  size?: number;
  protectLocalFile?(): () => void;
}

export function RemoteAttachmentPreview(props: {
  name: string;
  mediaKind?: 'audio' | 'video';
  resolve(signal: AbortSignal, forceRefresh?: boolean): Promise<ResolvedPreviewFile>;
  resolveForShare?(signal: AbortSignal): Promise<ResolvedPreviewFile>;
  onAudioPhaseChange?: (phase: AudioAttachmentPhase) => void;
  onClose(): void;
}) {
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
      if (controller.signal.aborted) throw new Error("ABORTED");
      return result;
    } finally {
      requests.current.delete(controller);
      signal?.removeEventListener("abort", abort);
    }
  }, []);
  const textKind = props.mediaKind ? null : botGroupTextAttachmentPreviewKind(props.name);
  const imagePreview = !textKind && !props.mediaKind && attachmentPreviewKind(props.name) === "image";
  const imageShare = useRemoteImageAttachmentShare(imagePreview, props.name, props.onClose);
  if (textKind)
    return (
      <BotGroupTextAttachmentPreview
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
  if (imagePreview)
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
        onShareImage={imageShare.share}
        onClose={imageShare.close}
      />
    );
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

function useRemoteImageAttachmentShare(enabled: boolean, name: string, onClose: () => void) {
  const historyActive = useMessageHistoryActive();
  const shareScope = useMemo<{ controller: AbortController | null }>(
    () => ({ controller: null }),
    [enabled, historyActive, name],
  );
  useLayoutEffect(() => {
    if (!enabled || !historyActive) return;
    const controller = new AbortController();
    shareScope.controller = controller;
    return () => {
      shareScope.controller = null;
      controller.abort();
    };
  }, [enabled, historyActive, shareScope]);

  const share: NonNullable<ImageLightboxProps["onShareImage"]> = async (_image, uri, mimeType) => {
    const signal = shareScope.controller?.signal;
    if (!signal || signal.aborted) return;
    let copy: string | null = null;
    try {
      copy = await downloadRemoteMediaShareTemp(uri, mimeType ?? "application/octet-stream", name, signal);
      if (signal.aborted) return;
      if (!copy) throw new Error("PREVIEW_DOWNLOAD_FAILED");
      await Sharing.shareAsync(copy, { mimeType });
    } finally {
      if (copy) remove(copy);
    }
  };
  return {
    share,
    close: () => {
      shareScope.controller?.abort();
      onClose();
    },
  };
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
  resolve(signal: AbortSignal, forceRefresh?: boolean): Promise<ResolvedPreviewFile>;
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
        if (abort.signal.aborted) return;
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
        shareWork.current = null;
      }
    })();
    shareWork.current = work;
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
            url={file.url}
            visible
            onError={() => setNativeFailed(true)}
            style={styles.root}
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
              accessibilityState={{ busy: sharing, disabled: sharing }}
              disabled={sharing}
              onPress={share}
              style={({ pressed }) => [styles.retry, styles.primary, { backgroundColor: colors.cta }, pressed && mobileInteractionStyles.pressed]}
              testID="message.attachmentPreviewShare"
            >
              {sharing ? <ActivityIndicator color={colors.ctaText} /> : (
                <Text style={[textStyles.body, { color: colors.ctaText }]}>{t("files.preview.exportShare")}</Text>
              )}
            </Pressable>
          </View>
        )}
      </View>
      <PreviewFooter />
      <PreviewHeader
        name={name}
        showTitle={kind !== "audio"}
        detail={file?.mimeType}
        onClose={onClose}
        actions={[
          {
            key: "share",
            label: t("message.attachmentPreview.share"),
            onPress: share,
            disabled: !file || sharing,
          },
        ]}
      />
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
