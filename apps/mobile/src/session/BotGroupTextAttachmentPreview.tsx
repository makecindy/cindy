import { attachmentFailureKey, attachmentRetryKey } from "./attachmentFailure";
import { NativePreviewModal } from "./NativePreviewModal";
import { presentNativeInformationalAlert } from "./nativeInformationalAlert";
import { usePreviewChromeFrame } from "./usePreviewChromeFrame";
import { TextDocumentPreview } from "./TextDocumentPreview";
import { PagedTextDocument } from './PagedTextDocument';
import { INLINE_TEXT_PREVIEW_BYTES, isBinaryPreviewText, openTextPages, type TextPreviewPages } from './textPreviewPages';
import {
  useCallback,
  useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ExternalLink } from 'lucide-react-native';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView,
  useSafeAreaInsets,
} from 'react-native-safe-area-context';
import { openBrowserAsync } from 'expo-web-browser';
import type { BotGroupAttachment } from '@cindy/maker-shared/botGroupChat';
import { extractRemoteFileExt, isHtmlFilePreviewCandidate, remoteFilePreviewKind } from '@cindy/maker-shared/file-preview';
import { Text } from '@/components/AppText';
import * as Sharing from "expo-sharing";
import { File } from "expo-file-system";
import type { ResolveRemoteMediaFn } from "./remoteMedia";
import {
  PreviewHeader,
  PreviewFooter,
} from "./PreviewChrome";
import { DiagramDocumentPreview } from "./DiagramDocumentPreview";
import { downloadRemoteMediaShareTemp } from "./remoteMediaDiskCacheExpo";
import { HtmlFileReader } from '@/session/HtmlFileReader';
import { MarkdownFileReader } from '@/session/MarkdownFileReader';
import { ReaderAppearance, useReaderPageColor } from '@/session/ReaderAppearance';
import { ReaderDisplayPanel } from '@/session/ReaderDisplayPanel';
import { withDownloadedRemoteMediaFile } from '@/session/remoteMediaDiskCacheExpo';
import { nativeFileSave } from './nativeFileSave';
import { saveMediaUrlToPhone } from './saveFileToPhone';
import { iconSize, radius, spacing, textStyles, useTheme } from '@/theme';

const NO_EXTERNAL_IMAGES: ReadonlyMap<string, { uri: string }> = new Map();

export type BotGroupTextAttachmentPreviewKind = 'html' | 'markdown' | 'json' | "text" | "diagram";

type PreviewState =
  | { status: 'loading' }
  | { status: 'ready'; text: string }
  | { status: 'paged'; pages: TextPreviewPages }
  | { status: 'empty' }
  | { status: 'failed'; reason?: ReturnType<typeof attachmentFailureKey> }
  | { status: 'no-space' }
  | { status: 'binary' };

type ResolveServerMedia = (id: string, signal?: AbortSignal) => Promise<BotGroupAttachment>;

type ReadResult = { kind: 'text'; text: string } | { kind: 'pages'; pages: TextPreviewPages } | { kind: 'binary' };

export function botGroupTextAttachmentPreviewKind(name: string): BotGroupTextAttachmentPreviewKind | null {
  if (remoteFilePreviewKind(name) === "drawio" ||
    /\.(mmd|mermaid)$/i.test(name)
  )
    return "diagram";
  if (remoteFilePreviewKind(name) !== 'text') return null;
  if (isHtmlFilePreviewCandidate(name)) return 'html';
  const extension = extractRemoteFileExt(name);
  if (extension === '.md' || extension === '.markdown') return 'markdown';
  if (extension === '.json') return 'json';
  return "text";
}

export function BotGroupTextAttachmentPreview({ attachmentId, fileName, kind, resolve,
  resolveDeviceMedia,
  deviceSource, onClose, embedded }: {
  embedded?: boolean;
  attachmentId: string;
  fileName: string;
  kind: BotGroupTextAttachmentPreviewKind;
  resolve?: ResolveServerMedia;
  resolveDeviceMedia?: ResolveRemoteMediaFn;
  deviceSource?: string;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const previewChrome = usePreviewChromeFrame();
  const [source, setSource] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [readingOptionsOpen, setReadingOptionsOpen] = useState(false);
  const closeReadingOptions = useCallback(() => setReadingOptionsOpen(false), []);
  const [saving, setSaving] = useState(false);
  const saveAvailable = !!nativeFileSave();
  const shareInFlight = useRef(false);
  const [state, setState] = useState<PreviewState>({ status: 'loading' });
  const controller = useRef<AbortController | null>(null);
  const resolveRef = useRef(resolve);
  resolveRef.current = resolve;

  const deviceRef = useRef(resolveDeviceMedia);
  deviceRef.current = resolveDeviceMedia;
  const authorizedSource = async (signal?: AbortSignal, forceRefresh = false) => {
    if (deviceRef.current && deviceSource)
      return deviceRef.current(
        { kind: "file", url: deviceSource, previewable: false },
        { front: true, signal, ...(forceRefresh ? { forceRefresh } : {}) },
      );
    if (!resolveRef.current) throw new Error("ATTACHMENT_RESOLVER_MISSING");
    const attachment = await resolveRef.current(attachmentId, signal);
    if (attachment.category !== 'file' || !attachment.url || !isCredentialFreeHttpsUrl(attachment.url))
      throw new Error('ATTACHMENT_PREVIEW_URL_INVALID');
    return { url: attachment.url, mimeType: attachment.mimeType, size: attachment.size };
  };
  const authorizedRef = useRef(authorizedSource);
  authorizedRef.current = authorizedSource;

  const load = useCallback(async (forceRefresh = false) => {
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    setState({ status: 'loading' });
    let diskFull = false;
    try {
      const attachment = await authorizedRef.current(request.signal, forceRefresh);
      if (request.signal.aborted) return;
      const result = await withDownloadedRemoteMediaFile<ReadResult>(
        attachment.url,
        attachment.mimeType || 'application/octet-stream',
        undefined,
        async (file) => {
          if (file.size > INLINE_TEXT_PREVIEW_BYTES) {
            const pages = await openTextPages(file);
            return isBinaryPreviewText(pages.first) ? { kind: 'binary' } : { kind: 'pages', pages };
          }
          const text = await file.text();
          return isBinaryPreviewText(text) ? { kind: 'binary' } : { kind: 'text', text };
        },
        request.signal,
        () => { diskFull = true; },
        {
          allowEmpty: true,
          expectedBytes: attachment.size || undefined,
          retainUntil: result => result.kind === 'pages' ? request.signal : undefined,
        },
      );
      if (request.signal.aborted) return;
      if (!result) {
        setState(diskFull ? { status: 'no-space' } : { status: 'failed' });
        return;
      }
      if (result.kind === 'pages') {
        setState({ status: 'paged', pages: result.pages });
        return;
      }
      setState(result.kind === 'binary'
        ? { status: 'binary' }
        : result.text.length === 0 ? { status: 'empty' } : { status: 'ready', text: result.text });
    } catch (error) {
      if (!request.signal.aborted) setState({ status: 'failed', reason: deviceRef.current ? attachmentFailureKey(error) : undefined });
    }
  }, [attachmentId, deviceSource, fileName]);

  useEffect(() => {
    void load();
    return () => { controller.current?.abort(); };
  }, [load]);

  const message = state.status === 'no-space'
    ? t('groupChat.server.attachmentPreviewNoSpace')
    : state.status === 'binary'
      ? t('groupChat.server.attachmentPreviewBinary')
      : state.status === 'empty'
        ? t('groupChat.server.attachmentPreviewEmpty')
        : t('groupChat.server.attachmentPreviewFailed');
  const openOutside = async () => {
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    setState({ status: 'loading' });
    try {
      const attachment = await authorizedRef.current(request.signal);
      if (request.signal.aborted) return;
      await openBrowserAsync(attachment.url);
      if (!request.signal.aborted) onClose();
    } catch {
      if (!request.signal.aborted) setState({ status: 'failed' });
    }
  };

  const share = async () => {
    if (shareInFlight.current) return;
    shareInFlight.current = true;
    setSharing(true);
    let uri: string | null = null;
    const request = controller.current;
    try {
      const attachment = await authorizedRef.current(request?.signal);
      if (request?.signal.aborted) return;
      uri = await downloadRemoteMediaShareTemp(
        attachment.url,
        attachment.mimeType ?? "application/octet-stream",
        fileName,
        request?.signal,
      );
      if (!uri) throw new Error("ATTACHMENT_DOWNLOAD_FAILED");
      if (!request?.signal.aborted)
        await Sharing.shareAsync(uri, { mimeType: attachment.mimeType });
    } catch {
      if (!request?.signal.aborted)
        presentNativeInformationalAlert(t("groupChat.server.attachmentFailed"));
    } finally {
      if (uri) {
        try {
          const file = new File(uri);
          if (file.exists) file.delete();
        } catch {
        }
      }
      shareInFlight.current = false;
      if (!controller.current?.signal.aborted) setSharing(false);
    }
  };

  const save = async () => {
    if (shareInFlight.current || !nativeFileSave()) return;
    shareInFlight.current = true;
    setSaving(true);
    const request = controller.current;
    try {
      const attachment = await authorizedRef.current(request?.signal);
      if (request?.signal.aborted) return;
      await saveMediaUrlToPhone(attachment.url, attachment.mimeType, fileName, request?.signal);
    } catch (error) {
      if (!request?.signal.aborted && !(error instanceof Error && error.message === 'FILE_SAVE_CANCELLED'))
        presentNativeInformationalAlert(t('files.preview.saveFailed'));
    } finally {
      shareInFlight.current = false;
      if (!controller.current?.signal.aborted) setSaving(false);
    }
  };

  const canvas = state.status === 'ready' && !source && kind === 'diagram';
  const readerActive = (state.status === 'ready' || state.status === 'paged')
    && (source || (kind !== 'html' && kind !== 'diagram'));
  const readerPageColor = useReaderPageColor();
  const content = (
        <SafeAreaView
          edges={canvas ? [] : ['bottom', 'left', 'right']}
          style={[styles.fill, { backgroundColor: (readerActive && readerPageColor) || colors.surface,
              paddingTop: canvas ? 0 : previewChrome.documentContentTop,
              paddingBottom: 0,
            }]}>
          <ReaderAppearance active={readerActive}>
          <PreviewHeader quickShare
            name={fileName}
            onClose={onClose}
            actions={[
              ...(kind === "markdown" || kind === "html" || kind === "diagram"
                ? [
                    {
                      key: "source",
                      label: t(
                        source
                          ? "files.preview.browserShowDocument"
                          : "files.preview.browserShowSource",
                      ),
                      onPress: () => setSource((value) => !value),
                    },
                  ]
                : []),
              ...(readerActive
                ? [
                    {
                      key: "reading",
                      label: t("message.readerDisplay.title"),
                      onPress: () => setReadingOptionsOpen(true),
                    },
                  ]
                : []),
              ...(saveAvailable ? [{
                key: "save",
                label: t("files.preview.saveToPhone"),
                disabled: sharing || saving,
                onPress: () => {
                  void save();
                },
              }] : []),
              {
                key: "share",
                label: t("message.attachmentPreview.share"),
                disabled: sharing || saving,
                onPress: () => {
                  void share();
                },
              },
            ]}
          />
          {state.status === 'loading' ? (
            <View style={[styles.fill, styles.messageState]} testID="groupChat.server.attachmentPreviewLoading">
              <ActivityIndicator color={colors.textSecondary} />
              <Text style={[textStyles.footnote, { color: colors.textSecondary }]}>{t('groupChat.server.attachmentPreviewLoading')}</Text>
            </View>
          ) : null}
          {state.status === 'failed' || state.status === 'no-space' || state.status === 'binary' || state.status === 'empty' ? (
            <ScrollView style={styles.fill} contentContainerStyle={styles.messageState} testID={'groupChat.server.attachmentPreview.' + state.status}>
              <Text style={[textStyles.footnote, styles.stateCopy, { color: colors.textSecondary }]}>{state.status === 'failed' && state.reason ? t(state.reason) : message}</Text>
              {state.status === 'failed' || state.status === 'no-space' ? (
                <Pressable accessibilityRole="button" onPress={() => { void load(true); }} style={[styles.action, { backgroundColor: colors.surfaceElevated, borderColor: colors.border }]} testID="groupChat.server.attachmentPreviewRetry">
                  <Text style={[textStyles.body, { color: colors.textPrimary }]}>{t(state.status === 'failed' && state.reason ? attachmentRetryKey(state.reason) : 'groupChat.server.attachmentPreviewRetry')}</Text>
                </Pressable>
              ) : null}
              {!resolveDeviceMedia &&
              kind !== 'html' && (state.status === 'no-space' || state.status === 'binary') ? (
                <Pressable accessibilityRole="button" onPress={() => { void openOutside(); }} style={[styles.action, { backgroundColor: colors.surfaceElevated, borderColor: colors.border }]} testID="groupChat.server.attachmentPreviewOpenOutside">
                  <ExternalLink color={colors.textPrimary} size={iconSize.md} />
                  <Text style={[textStyles.body, { color: colors.textPrimary }]}>{t('groupChat.server.attachmentPreviewOpenOutside')}</Text>
                </Pressable>
              ) : null}
            </ScrollView>
          ) : null}
          {state.status === 'paged' ? (
            <PagedTextDocument
              key={state.pages.file.uri}
              pages={state.pages}
              name={fileName}
              rendered={!source && (kind === 'html' || kind === 'markdown' || kind === 'diagram') ? kind : undefined}
              showSource={() => setSource(true)}
              onFailure={() => setState({ status: 'failed' })}
              testID={kind === 'json' ? 'groupChat.server.attachmentJsonPreview' : undefined}
            />
          ) : null}
          {state.status === 'ready' && !source && kind === "diagram" ? (
            <DiagramDocumentPreview source={state.text} name={fileName} />
          ) : null}
          {state.status === "ready" && !source && kind === 'html' ? (
            <HtmlFileReader onFailure={() => setState({ status: 'failed' })} html={state.text} javaScriptEnabled={false} testID="groupChat.server.attachmentHtmlPreview" />
          ) : null}
          {state.status === 'ready' && !source && kind === 'markdown' ? (
            <MarkdownFileReader onFailure={() => setState({ status: 'failed' })} markdown={state.text} imageSources={NO_EXTERNAL_IMAGES} testID="groupChat.server.attachmentMarkdownPreview" />
          ) : null}
          {state.status === 'ready' &&
          (source || kind === "json" || kind === "text") ? (
            <TextDocumentPreview text={state.text} testID={kind === "json" ? "groupChat.server.attachmentJsonPreview" : undefined} />
              ) : null}
              <PreviewFooter />
          </ReaderAppearance>
          {readingOptionsOpen && readerActive ? <ReaderDisplayPanel onClose={closeReadingOptions} /> : null}
        </SafeAreaView>
  );
  if (embedded) return content;
  return (
    <NativePreviewModal visible animationType="slide" presentationStyle="fullScreen" supportedOrientations={['portrait', 'landscape']} onRequestClose={onClose}>
      <SafeAreaProvider>{content}</SafeAreaProvider>
    </NativePreviewModal>
  );
}

function isCredentialFreeHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  messageState: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', gap: spacing.md, padding: spacing.xl },
  stateCopy: { textAlign: 'center' },
  action: { minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.xs, paddingHorizontal: spacing.lg, borderRadius: radius.pill, borderWidth: StyleSheet.hairlineWidth },
});
