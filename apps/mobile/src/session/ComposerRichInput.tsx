import { ComposerNativeInput, nativeComposerAvailable, nativeComposerEarlyEditsAvailable } from './ComposerNativeInput';
import { forwardRef, useCallback, useEffect, useMemo, useRef } from 'react';
import { AppState, Platform, StyleSheet } from 'react-native';
import { requireOptionalNativeModule } from 'expo';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import Animated, { useAnimatedStyle, type SharedValue } from 'react-native-reanimated';
import { File, Paths } from 'expo-file-system';
import * as Clipboard from 'expo-clipboard';
import {
  composerDocumentProjectedText,
  composerDocumentsEqual,
  composerCaretPosition,
  composerSelectionOffset,
  parseStoredComposerDocument,
  type ComposerDocument,
  type ComposerSelection,
  type ComposerNode,
  type ResolvedSessionLinkSemantic,
} from '@/session/composerDocument';
import { composerNodesForBoundedPlainTextPaste } from '@/session/composerPaste';
import { buildComposerRichInputHtml, type ComposerRichInputTheme } from '@/session/composerRichInputHtml';
import type { ComposerTextScrollEdge } from '@/session/composerResize';
import { COMPOSER_SINGLE_LINE_HEIGHT } from '@/session/composerTextMetrics';
import {
  parseComposerWebMessage,
  type ComposerWebMessage,
} from '@/session/composerRichInputProtocol';
import { COMPOSER_PASTED_IMAGE_FILE_PREFIX } from '@/session/pastedImageAttachment';
import { registerMobileMessageWebView } from '@/session/mobileMessageWebViewMetrics';
import { useComposerWebViewRecovery } from '@/session/useComposerWebViewRecovery';
import { Gesture, GestureDetector } from '@/platform/gestureHandler';

interface ComposerInputSnapshot {
  document: ComposerDocument;
  send?: { document: ComposerDocument; revision: number };
}

export type ComposerLateDraftDetachOutcome = 'detached' | 'not-detached' | 'webview-rebuilt';
export type ComposerDraftDetachOutcome = ComposerLateDraftDetachOutcome | 'unknown';

export interface ComposerRichInputHandle {
  flushDocument?(isCurrent?: () => boolean): Promise<ComposerDocument>;
  captureDraftForSend?(clickedAt: number, isCurrent: () => boolean): Promise<{
    document: ComposerDocument;
    detach(): Promise<boolean>;
    detachWithOutcome?(onLateDetach?: (outcome: ComposerLateDraftDetachOutcome) => void): Promise<ComposerDraftDetachOutcome>;
  }>;
  detachDraftForSend?(expected: ComposerDocument): Promise<boolean>;
  captureDraftDetachForSend?(expected: ComposerDocument, clickedAt: number): () => Promise<boolean>;
  getSelection(draft: string): ComposerSelection;
  rememberSelection(draft: string, selection: { start: number; end: number }): void;
  applyDocumentAndSetSelectionToEnd(document: ComposerDocument, options?: { focus?: boolean }): void;
  applyDocumentAndFocusSelection(document: ComposerDocument, offset: number, options?: { showKeyboardIf: () => boolean; voiceKeyboardRound?: string }): void;
  applyDocumentAndSetSelection(document: ComposerDocument, offset: number, options?: { continuingVoiceEdit: true }): void;
  blur(): void;
  dismissKeyboard?(): void;
  focus(options?: { showKeyboard: boolean }): void;
  insertNode(node: ComposerNode): void;
}

export interface ComposerRichInputProps {
  preserveEditsBeforeSendClear?: boolean;
  accessibilityHint?: string;
  accessibilityLabel: string;
  document: ComposerDocument;
  editable?: boolean;
  height: number;
  animatedHeight?: SharedValue<number>;
  hidden?: boolean;
  caretHidden?: boolean;
  maxHeight: number;
  onBlur?: () => void;
  onChangeDocument(document: ComposerDocument): void;
  onFocus?: () => void;
  onHardwareSubmit?: () => void;
  onHeightChange?: (height: number) => void;
  onPasteImages?: (uris: string[]) => void;
  onPasteImagesLoadFailed?: () => void;
  onPasteImagesLoading?: (count: number) => void;
  onScrollEdgeChange?: (edge: ComposerTextScrollEdge) => void;
  opticalPadding?: boolean;
  placeholder: string;
  resolveSessionLinkLabel?: (href: string) => Promise<ResolvedSessionLinkSemantic | null>;
  testID?: string;
  theme: ComposerRichInputTheme;
}

interface PendingImagePaste {
  deliver: ComposerRichInputProps['onPasteImages'];
  fail: ComposerRichInputProps['onPasteImagesLoadFailed'];
  expectedCount: number;
  settledIndexes: Set<number>;
  urisByIndex: Map<number, string>;
}

const ComposerWebInput = forwardRef<ComposerRichInputHandle, ComposerRichInputProps>(
  function ComposerRichInput({
    accessibilityHint,
    accessibilityLabel,
    animatedHeight,
    document,
    editable = true,
    height,
    hidden = false,
    maxHeight,
    onBlur,
    onChangeDocument,
    onFocus,
    onHardwareSubmit,
    onHeightChange,
    onPasteImages,
    onPasteImagesLoadFailed,
    onPasteImagesLoading,
    onScrollEdgeChange,
    opticalPadding = true,
    placeholder,
    resolveSessionLinkLabel,
    testID,
    theme,
  }, forwardedRef) {
    const webViewRef = useRef<WebView | null>(null);
    useEffect(() => registerMobileMessageWebView('composer'), []);
    const readyRef = useRef(false);
    const webSignatureRef = useRef('');
    const localDocumentsRef = useRef(new WeakSet<ComposerDocument>());
    const projectedDraft = useMemo(() => composerDocumentProjectedText(document), [document]);
    const webDocumentRef = useRef({ document, draft: projectedDraft, id: 0 });
    const editRevisionRef = useRef(0);
    const selectionRef = useRef<(ComposerSelection & { draft: string }) | null>(null);
    const pendingDocumentRef = useRef<{
      document: ComposerDocument;
      focusAfter: boolean;
      caret?: { nodeIndex: number; offset: number };
    } | null>(null);
    const pendingFocusRef = useRef(false);
    const pendingKeyboardRef = useRef<(() => boolean) | undefined>(undefined);
    const askingKeyboardRef = useRef<(() => boolean) | undefined>(undefined);
    const pendingNodeInsertionsRef = useRef<ComposerNode[]>([]);
    const pendingImagePastesRef = useRef(new Map<string, PendingImagePaste>());
    const pendingImagePasteOrderRef = useRef<string[]>([]);
    const pastedImageFileSequenceRef = useRef(0);
    const pendingPastedImageFilesRef = useRef(new Set<string>());
    const disposedRef = useRef(false);
    const snapshotSequenceRef = useRef(0);
    const timedOutDetachRef = useRef<{
      requestId: number;
      documentId: number;
      generation: number;
      resolve(outcome: ComposerLateDraftDetachOutcome): void;
    } | null>(null);
    const pendingSnapshotRef = useRef<{
      requestId: number;
      startedAt: number;
      documentId: number;
      isCurrent?: () => boolean;
      intent?: 'capture' | 'detach';
      resolve(snapshot: ComposerInputSnapshot): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
    } | null>(null);
    const rejectSnapshot = useCallback((error = new Error('COMPOSER_SNAPSHOT_UNAVAILABLE')) => {
      const pending = pendingSnapshotRef.current;
      if (!pending) return;
      pendingSnapshotRef.current = null;
      clearTimeout(pending.timer);
      pending.reject(error);
    }, []);
    const hardwareSubmitEnabled = Platform.OS === 'ios' && Platform.isPad && editable && !hidden && !!onHardwareSubmit;
    const runtimeConfig = useMemo(() => ({
      accessibilityLabel,
      editable,
      hardwareSubmitEnabled,
      maxHeight,
      opticalPadding,
      placeholder,
      theme,
    }), [
      accessibilityLabel,
      editable,
      hardwareSubmitEnabled,
      maxHeight,
      opticalPadding,
      placeholder,
      theme.background,
      theme.border,
      theme.chip,
      theme.focus,
      theme.placeholder,
      theme.text,
      theme.textSecondary,
    ]);

    const inject = useCallback((script: string) => {
      webViewRef.current?.injectJavaScript(`try { ${script} } catch (_) {} true;`);
    }, []);
    const forgetFocus = useCallback(() => {
      pendingFocusRef.current = false;
      pendingKeyboardRef.current = undefined;
      askingKeyboardRef.current = undefined;
      if (pendingDocumentRef.current) pendingDocumentRef.current.focusAfter = false;
    }, []);
    const blurEditor = useCallback(() => {
      forgetFocus();
      if (readyRef.current) inject('window.cindyComposer.blur();');
    }, [forgetFocus, inject]);
    const dismissKeyboard = useCallback(() => {
      if (Platform.OS !== 'android') return;
      forgetFocus();
      if (readyRef.current) inject('window.cindyComposer.hideKeyboard();');
    }, [forgetFocus, inject]);
    const cancelKeyboardRequest = useCallback(() => {
      if (pendingKeyboardRef.current || askingKeyboardRef.current) blurEditor();
    }, [blurEditor]);
    const recovery = useComposerWebViewRecovery(inject, () => {
      readyRef.current = false;
      const timedOutDetach = timedOutDetachRef.current;
      timedOutDetachRef.current = null;
      if (timedOutDetach) queueMicrotask(() => timedOutDetach.resolve('webview-rebuilt'));
      rejectSnapshot(pendingSnapshotRef.current?.intent === 'detach'
        ? new Error('COMPOSER_WEBVIEW_REBUILT') : undefined);
      blurEditor();
      const failedPastes = [...pendingImagePastesRef.current.values()];
      pendingImagePastesRef.current.clear();
      pendingImagePasteOrderRef.current = [];
      const pendingUris = [...pendingPastedImageFilesRef.current];
      pendingPastedImageFilesRef.current.clear();
      if (pendingUris.length > 0) void deleteComposerPastedImageUris(pendingUris);
      for (const batch of failedPastes) batch.fail?.();
      onBlur?.();
    }, () => readyRef.current);
    const { generation, current: currentGeneration } = recovery;
    const runtimeConfigRef = useRef(runtimeConfig);
    runtimeConfigRef.current = runtimeConfig;
    const source = useMemo(() => ({
      html: buildComposerRichInputHtml({
        ...runtimeConfigRef.current,
        document: webDocumentRef.current.document,
        platform: Platform.OS === 'ios' ? 'ios' : Platform.OS === 'android' ? 'android' : 'default',
      }),
    }), [generation]);
    const focusEditor = useCallback((options?: { showKeyboard: boolean }) => {
      const ready = readyRef.current;
      if (!ready) {
        recovery.onInteraction();
        pendingFocusRef.current = true;
      }
      if (options?.showKeyboard && Platform.OS === 'android') pendingKeyboardRef.current = () => true;
      if (!ready) return;
      inject('window.cindyComposer.focus();');
      if (Platform.OS === 'android') webViewRef.current?.requestFocus();
    }, [inject, recovery.onInteraction]);
    const handleTouchStart = useCallback(() => {
      if (hidden || !editable) return;
      if (recovery.onInteraction()) pendingFocusRef.current = true;
    }, [editable, hidden, recovery.onInteraction]);
    const applyDocument = useCallback((
      value: ComposerDocument,
      focusAfter = false,
      caret?: { nodeIndex: number; offset: number },
      showKeyboardIf?: () => boolean,
    ) => {
      rejectSnapshot();
      pendingKeyboardRef.current = Platform.OS === 'android' && focusAfter ? showKeyboardIf : undefined;
      if (value !== webDocumentRef.current.document && selectionRef.current?.atomRange) selectionRef.current = null;
      const documentId = webDocumentRef.current.id + 1;
      editRevisionRef.current = 0;
      webDocumentRef.current = { document: value, draft: composerDocumentProjectedText(value), id: documentId };
      if (!readyRef.current) {
        pendingDocumentRef.current = { document: value, focusAfter, caret };
        return;
      }
      inject(`window.cindyComposer.applyDocument(${JSON.stringify(value)}, ${focusAfter}, ${JSON.stringify(caret) ?? 'null'}, ${documentId});`);
      if (focusAfter && Platform.OS === 'android') webViewRef.current?.requestFocus();
    }, [inject, rejectSnapshot]);

    useEffect(() => {
      if (localDocumentsRef.current.delete(document)) return;
      const signature = JSON.stringify(document);
      if (signature === webSignatureRef.current) return;
      webSignatureRef.current = signature;
      applyDocument(document);
    }, [applyDocument, document]);
    useEffect(() => {
      if (!editable || hidden) cancelKeyboardRequest();
    }, [cancelKeyboardRequest, editable, hidden]);
    useEffect(() => {
      const subscription = AppState.addEventListener('change', (state) => {
        if (state !== 'active') cancelKeyboardRequest();
      });
      return () => { subscription.remove(); cancelKeyboardRequest(); };
    }, [cancelKeyboardRequest]);
    useEffect(() => {
      inject(`window.cindyComposer.setConfig(${JSON.stringify(runtimeConfig)});`);
    }, [inject, runtimeConfig]);

    useEffect(() => {
      if (!forwardedRef) return undefined;
      const requestSnapshot = (
        injectSnapshot: (requestId: number, expiresAt: number) => void,
        isCurrent?: () => boolean,
        intent?: 'capture' | 'detach',
        onLateDetach?: (outcome: ComposerLateDraftDetachOutcome) => void,
      ): Promise<ComposerInputSnapshot> => {
        if (!readyRef.current || disposedRef.current) return Promise.reject(new Error('COMPOSER_SNAPSHOT_UNAVAILABLE'));
        rejectSnapshot();
        return new Promise<ComposerInputSnapshot>((resolve, reject) => {
          const requestId = ++snapshotSequenceRef.current;
          const startedAt = Date.now();
          const documentId = webDocumentRef.current.id;
          const expiresAt = startedAt + 3000;
          const requestGeneration = currentGeneration.current;
          const timer = setTimeout(() => {
            const pending = pendingSnapshotRef.current;
            if (pending?.requestId !== requestId) return;
            if (intent !== 'detach') {
              rejectSnapshot();
              return;
            }
            pending.timer = setTimeout(() => {
              if (pendingSnapshotRef.current?.requestId !== requestId) return;
              if (onLateDetach) timedOutDetachRef.current = { requestId, documentId, generation: requestGeneration, resolve: onLateDetach };
              rejectSnapshot();
            }, 3000);
            inject(`window.cindyComposer.reconcileDraftDetach(${requestId}, ${documentId});`);
          }, 3000);
          pendingSnapshotRef.current = { requestId, startedAt, documentId, isCurrent, intent, resolve, reject, timer };
          injectSnapshot(requestId, expiresAt);
        });
      };
      const prepareDetach = (expected: ComposerDocument, id: number, revision: number, clickedAt: number) => async (onLateDetach?: (outcome: ComposerLateDraftDetachOutcome) => void): Promise<ComposerDraftDetachOutcome> => {
        if (webDocumentRef.current.id !== id || !readyRef.current || disposedRef.current) return 'not-detached';
        try {
          await requestSnapshot(
            (requestId, expiresAt) => inject(`window.cindyComposer.detachDraftAfterEdits(${requestId}, ${JSON.stringify(expected)}, ${id}, ${revision}, ${clickedAt}, ${expiresAt});`),
            undefined, 'detach', onLateDetach,
          );
          return 'detached';
        } catch (error) {
          if (error instanceof Error) {
            if (error.message === 'COMPOSER_DRAFT_NOT_DETACHED') return 'not-detached';
            if (error.message === 'COMPOSER_WEBVIEW_REBUILT') return 'webview-rebuilt';
          }
          return 'unknown';
        }
      };
      const handle: ComposerRichInputHandle = {
        flushDocument: async (isCurrent) => (await requestSnapshot(
          requestId => inject(`window.cindyComposer.snapshot(${requestId});`), isCurrent,
        )).document,
        ...(Platform.OS === 'ios' ? {
          async captureDraftForSend(clickedAt: number, isCurrent: () => boolean) {
            const { id } = webDocumentRef.current;
            const { send } = await requestSnapshot(
              requestId => inject(`window.cindyComposer.captureDraftForSend(${requestId}, ${clickedAt});`),
              isCurrent, 'capture',
            );
            if (!send) throw new Error('COMPOSER_SNAPSHOT_UNAVAILABLE');
            const detachWithOutcome = prepareDetach(send.document, id, send.revision, clickedAt);
            return { document: send.document, detachWithOutcome, detach: async () => await detachWithOutcome() === 'detached' };
          },
        } : {}),
        captureDraftDetachForSend(expected, clickedAt) {
          const detach = prepareDetach(expected, webDocumentRef.current.id, editRevisionRef.current, clickedAt);
          return async () => await detach() === 'detached';
        },
        detachDraftForSend: async (expected) => {
          if (!composerDocumentsEqual(expected, webDocumentRef.current.document)) return false;
          try {
            await requestSnapshot(
              (requestId, expiresAt) => inject(`window.cindyComposer.detachDraftForSend(${requestId}, ${JSON.stringify(expected)}, ${webDocumentRef.current.id}, ${expiresAt});`),
              undefined, 'detach',
            );
            return true;
          } catch {
            return false;
          }
        },
        getSelection: (draft) => {
          const saved = selectionRef.current;
          return saved?.draft === draft
            ? { start: saved.start, end: saved.end, ...(saved.atomRange ? { atomRange: saved.atomRange } : {}) }
            : { start: draft.length, end: draft.length };
        },
        rememberSelection: (draft, selection) => {
          selectionRef.current = { draft, ...selection };
        },
        applyDocumentAndSetSelectionToEnd: (value, options) => {
          webSignatureRef.current = JSON.stringify(value);
          if (options?.focus === false) applyDocument(value, false, { nodeIndex: value.nodes.length, offset: 0 });
          else applyDocument(value, true);
        },
        applyDocumentAndFocusSelection: (value, offset, options) => {
          webSignatureRef.current = JSON.stringify(value);
          applyDocument(value, true, composerCaretPosition(value, offset), options?.showKeyboardIf);
        },
        applyDocumentAndSetSelection: (value, offset, options) => {
          webSignatureRef.current = JSON.stringify(value);
          const pending = options?.continuingVoiceEdit ? pendingKeyboardRef.current : undefined;
          applyDocument(value, pending?.() === true, composerCaretPosition(value, offset), pending);
        },
        blur: blurEditor,
        dismissKeyboard,
        focus: focusEditor,
        insertNode: (node) => {
          if (!readyRef.current) {
            pendingNodeInsertionsRef.current.push(node);
            return;
          }
          inject(`window.cindyComposer.insertNode(${JSON.stringify(node)});`);
        },
      };
      if (typeof forwardedRef === 'function') forwardedRef(handle);
      else forwardedRef.current = handle;
      return () => {
        if (typeof forwardedRef === 'function') forwardedRef(null);
        else forwardedRef.current = null;
      };
    }, [applyDocument, blurEditor, currentGeneration, dismissKeyboard, focusEditor, forwardedRef, inject, rejectSnapshot]);

    const persistPastedImage = useCallback(async (
      message: Extract<ComposerWebMessage, { type: 'paste-image' }>,
    ): Promise<string> => {
      if (!message.base64) throw new Error('empty pasted image');
      const extension = extensionForMime(message.mimeType);
      const sequence = ++pastedImageFileSequenceRef.current;
      const file = new File(
        Paths.cache,
        `${COMPOSER_PASTED_IMAGE_FILE_PREFIX}${Date.now()}-${sequence}.${extension}`,
      );
      const FileSystem = await import('expo-file-system/legacy');
      pendingPastedImageFilesRef.current.add(file.uri);
      try {
        await FileSystem.writeAsStringAsync(file.uri, message.base64, {
          encoding: FileSystem.EncodingType.Base64,
        });
        if (disposedRef.current || generation !== currentGeneration.current) {
          throw new Error('composer disposed during pasted image write');
        }
        return file.uri;
      } catch (error) {
        await FileSystem.deleteAsync(file.uri, { idempotent: true }).catch(() => undefined);
        pendingPastedImageFilesRef.current.delete(file.uri);
        throw error;
      }
    }, [generation, currentGeneration]);

    const drainCompletedImagePastes = useCallback(() => {
      while (pendingImagePasteOrderRef.current.length > 0) {
        const requestId = pendingImagePasteOrderRef.current[0];
        const batch = pendingImagePastesRef.current.get(requestId);
        if (!batch || batch.settledIndexes.size < batch.expectedCount) return;
        pendingImagePasteOrderRef.current.shift();
        pendingImagePastesRef.current.delete(requestId);
        const uris = [...batch.urisByIndex.entries()]
          .sort(([left], [right]) => left - right)
          .map(([, uri]) => uri);
        if (uris.length > 0 && batch.deliver) {
          for (const uri of uris) pendingPastedImageFilesRef.current.delete(uri);
          batch.deliver(uris);
        } else {
          if (uris.length > 0) {
            for (const uri of uris) pendingPastedImageFilesRef.current.delete(uri);
            void deleteComposerPastedImageUris(uris);
          }
          batch.fail?.();
        }
      }
    }, []);

    useEffect(() => {
      disposedRef.current = false;
      return () => {
        disposedRef.current = true;
        rejectSnapshot();
        pendingImagePastesRef.current.clear();
        pendingImagePasteOrderRef.current = [];
        const pendingUris = [...pendingPastedImageFilesRef.current];
        pendingPastedImageFilesRef.current.clear();
        if (pendingUris.length > 0) void deleteComposerPastedImageUris(pendingUris);
      };
    }, [rejectSnapshot]);

    const settlePastedImage = useCallback((
      requestId: string,
      index: number,
      uri?: string,
    ) => {
      const batch = pendingImagePastesRef.current.get(requestId);
      if (!batch || index < 0 || index >= batch.expectedCount || batch.settledIndexes.has(index)) return;
      batch.settledIndexes.add(index);
      if (uri) batch.urisByIndex.set(index, uri);
      drainCompletedImagePastes();
    }, [drainCompletedImagePastes]);

    const commitPlainTextPaste = useCallback(async (
      message: Extract<ComposerWebMessage, { type: 'paste-text-request' }>,
    ) => {
      let text = message.text ?? '';
      if (!text) {
        try {
          text = await Clipboard.getStringAsync();
        } catch {
          text = '';
        }
      }
      if (disposedRef.current || generation !== currentGeneration.current) return;
      const nodes = composerNodesForBoundedPlainTextPaste(text);
      if (!nodes) {
        inject(
          `window.cindyComposer.commitPaste(${JSON.stringify(message.requestId)}, []);`,
        );
        return;
      }
      inject(
        `window.cindyComposer.commitPaste(${JSON.stringify(message.requestId)}, ${JSON.stringify(nodes)});`,
      );
      if (!resolveSessionLinkLabel) return;
      const hrefs = new Set(nodes.flatMap((node) => (
        node.type === 'session-link' && node.titled !== true ? [node.href] : []
      )));
      hrefs.forEach((href) => {
        void resolveSessionLinkLabel(href)
          .then((semantic) => {
            if (!semantic || disposedRef.current || generation !== currentGeneration.current) return;
            inject(
              `window.cindyComposer.resolveSessionLink(${JSON.stringify(href)}, ${JSON.stringify(semantic)});`,
            );
          })
          .catch(() => {
          });
      });
    }, [inject, resolveSessionLinkLabel, generation, currentGeneration]);

    const handleMessage = useCallback((event: WebViewMessageEvent) => {
      if (disposedRef.current) return;
      if (generation !== currentGeneration.current) return;
      const message = parseComposerWebMessage(event.nativeEvent.data);
      if (!message) return;
      if (message.type === 'pong') return recovery.onPong(message.id);
      if (message.type === 'ready') {
        timedOutDetachRef.current = null;
        rejectSnapshot();
        recovery.onReady();
        readyRef.current = true;
        inject(`window.cindyComposer.setConfig(${JSON.stringify(runtimeConfig)});`);
        const pending = pendingDocumentRef.current;
        const pendingKeyboard = pendingKeyboardRef.current;
        pendingDocumentRef.current = null;
        if (pending) applyDocument(pending.document, pending.focusAfter, pending.caret, pendingKeyboardRef.current);
        else applyDocument(webDocumentRef.current.document);
        const pendingNodeInsertions = pendingNodeInsertionsRef.current;
        pendingNodeInsertionsRef.current = [];
        for (const node of pendingNodeInsertions) {
          inject(`window.cindyComposer.insertNode(${JSON.stringify(node)});`);
        }
        if (pendingFocusRef.current) {
          pendingFocusRef.current = false;
          pendingKeyboardRef.current = pendingKeyboard;
          focusEditor();
        }
        return;
      }
      if (message.type === 'change' || message.type === 'snapshot' || message.type === 'hidden-snapshot') {
        const timedOut = timedOutDetachRef.current;
        const lateProof = timedOut && timedOut.generation === generation && message.documentId === timedOut.documentId
          && (message.type === 'change' ? message.detachedRequestId === timedOut.requestId
            : message.type === 'snapshot' && message.requestId === timedOut.requestId)
          && 'editRevision' in message && message.editRevision !== undefined && parseStoredComposerDocument(message.document)
          ? timedOut.resolve : undefined;
        if (lateProof) {
          timedOutDetachRef.current = null;
          if (message.type === 'snapshot') {
            lateProof(message.pendingPaste ? 'not-detached' : 'detached');
            return;
          }
        }
        const candidate = pendingSnapshotRef.current;
        const reportsDetach = message.type === 'change' && candidate?.intent === 'detach'
          && message.documentId === candidate.documentId && message.detachedRequestId === candidate.requestId;
        const pending = message.type !== 'change' || reportsDetach ? candidate : null;
        if (message.type !== 'change') {
          if (!pending) return;
          if (message.type === 'snapshot' && pending.requestId !== message.requestId) return;
          if (message.type === 'hidden-snapshot' && (pending.intent || message.capturedAt < pending.startedAt
            || message.documentId !== pending.documentId)) return;
          if (pending.isCurrent?.() === false) { rejectSnapshot(); return; }
          if (message.documentId !== pending.documentId) { rejectSnapshot(); return; }
          if (message.pendingPaste) {
            rejectSnapshot(pending.intent === 'detach' ? new Error('COMPOSER_DRAFT_NOT_DETACHED') : undefined);
            return;
          }
        }
        if ((message.documentId ?? 0) !== webDocumentRef.current.id) {
          lateProof?.('detached');
          return;
        }
        let send: ComposerInputSnapshot['send'];
        if (pending?.intent === 'capture') {
          if (message.type !== 'snapshot' || message.sendRevision === undefined) { rejectSnapshot(); return; }
          const captured = parseStoredComposerDocument(message.sendDocument);
          if (!captured) { rejectSnapshot(); return; }
          send = { document: captured, revision: message.sendRevision };
        }
        const freshDetachProof = timedOut && pending && message.type === 'snapshot' && message.editRevision !== undefined
          && timedOut.generation === generation && message.documentId === timedOut.documentId
          && message.detachedRequestId === timedOut.requestId && parseStoredComposerDocument(message.document)
          ? timedOut : undefined;
        const confirmFreshDetach = () => {
          if (!freshDetachProof || timedOutDetachRef.current !== freshDetachProof) return;
          timedOutDetachRef.current = null;
          freshDetachProof.resolve('detached');
        };
        if ('editRevision' in message && message.editRevision !== undefined) {
          if (message.editRevision < editRevisionRef.current) {
            if (pending) {
              pendingSnapshotRef.current = null;
              clearTimeout(pending.timer);
              confirmFreshDetach();
              pending.resolve({ document: webDocumentRef.current.document, send });
            }
            lateProof?.('detached');
            return;
          }
          editRevisionRef.current = message.editRevision;
        }
        const normalized = parseStoredComposerDocument(message.document);
        if (!normalized) { if (pending) rejectSnapshot(); return; }
        if (pending) {
          pendingSnapshotRef.current = null;
          clearTimeout(pending.timer);
        }
        if (selectionRef.current?.atomRange) selectionRef.current = null;
        webSignatureRef.current = JSON.stringify(normalized);
        webDocumentRef.current = { document: normalized, draft: composerDocumentProjectedText(normalized), id: webDocumentRef.current.id };
        localDocumentsRef.current.add(normalized);
        onChangeDocument(normalized);
        confirmFreshDetach();
        pending?.resolve({ document: normalized, send });
        lateProof?.('detached');
        return;
      }
      if (message.type === 'selection') {
        const current = webDocumentRef.current;
        if (message.documentId !== current.id) return;
        const showKeyboardIf = pendingKeyboardRef.current;
        pendingKeyboardRef.current = undefined;
        if (hidden) return;
        const start = composerSelectionOffset(current.document, message.before);
        const end = composerSelectionOffset(current.document, message.through);
        if (start !== null && end !== null && start <= end && end <= current.draft.length) {
          selectionRef.current = { draft: current.draft, start, end,
            atomRange: { start: message.before.atomCount, end: message.through.atomCount } };
          if (showKeyboardIf && runtimeConfig.editable && AppState.currentState === 'active' && showKeyboardIf()) {
            askingKeyboardRef.current = showKeyboardIf;
            const isCurrent = () => askingKeyboardRef.current === showKeyboardIf;
            void requestAndroidComposerKeyboard(event, () => isCurrent() && showKeyboardIf()).catch(() => undefined)
              .finally(() => { if (isCurrent()) askingKeyboardRef.current = undefined; });
          }
        }
        return;
      }
      if (message.type === 'height') {
        if (Number.isFinite(message.height)) {
          onHeightChange?.(Math.max(COMPOSER_SINGLE_LINE_HEIGHT, Math.min(maxHeight, message.height)));
        }
        return;
      }
      if (message.type === 'scroll-edge') return onScrollEdgeChange?.({ atTop: message.atTop, atBottom: message.atBottom });
      if (message.type === 'focus') return onFocus?.();
      if (message.type === 'blur') {
        pendingKeyboardRef.current = undefined;
        askingKeyboardRef.current = undefined;
        return onBlur?.();
      }
      if (message.type === 'hardware-submit') {
        if (hardwareSubmitEnabled) onHardwareSubmit?.();
        return;
      }
      if (message.type === 'paste-text-request') {
        void commitPlainTextPaste(message);
        return;
      }
      if (message.type === 'paste-images-start') {
        pendingImagePastesRef.current.set(message.requestId, {
          deliver: onPasteImages,
          fail: onPasteImages ? onPasteImagesLoadFailed : undefined,
          expectedCount: message.count,
          settledIndexes: new Set(),
          urisByIndex: new Map(),
        });
        pendingImagePasteOrderRef.current.push(message.requestId);
        if (onPasteImages) onPasteImagesLoading?.(Math.max(0, message.count));
        return;
      }
      if (message.type === 'paste-image-failed') {
        settlePastedImage(message.requestId, message.index);
        return;
      }
      if (message.type === 'paste-image') {
        void persistPastedImage(message)
          .then((uri) => {
            if (generation === currentGeneration.current && !disposedRef.current) {
              settlePastedImage(message.requestId, message.index, uri);
            } else {
              void deleteComposerPastedImageUris([uri]);
            }
          })
          .catch(() => {
            if (generation === currentGeneration.current && !disposedRef.current) {
              settlePastedImage(message.requestId, message.index);
            }
          });
      }
    }, [applyDocument, commitPlainTextPaste, focusEditor, hardwareSubmitEnabled, hidden, inject, maxHeight, onBlur, onChangeDocument, onFocus, onHardwareSubmit, onHeightChange, onPasteImages, onPasteImagesLoadFailed, onPasteImagesLoading, onScrollEdgeChange, persistPastedImage, runtimeConfig, settlePastedImage, generation, currentGeneration, recovery.onPong, recovery.onReady, rejectSnapshot]);

    const heightStyle = useAnimatedStyle(() => ({ height: animatedHeight?.value ?? height }));
    const touchGesture = useMemo(() => Gesture.Native().enabled(Platform.OS === 'android'), []);
    return (
      <GestureDetector gesture={touchGesture}>
      <Animated.View style={[styles.frame, heightStyle, { opacity: hidden ? 0 : 1 }]}
        onTouchStart={handleTouchStart}>
      <WebView
        key={generation}
        ref={webViewRef}
        onContentProcessDidTerminate={recovery.onTerminated}
        onRenderProcessGone={recovery.onTerminated}
        accessibilityHint={accessibilityHint}
        accessibilityLabel={accessibilityLabel}
        accessibilityElementsHidden={hidden}
        importantForAccessibility={hidden ? 'no-hide-descendants' : 'auto'}
        allowFileAccess={false}
        hideKeyboardAccessoryView={Platform.OS === 'ios' && !Platform.isPad}
        javaScriptEnabled
        keyboardDisplayRequiresUserAction={false}
        onMessage={handleMessage}
        originWhitelist={['about:blank']}
        scrollEnabled={false}
        setSupportMultipleWindows={false}
        source={source}
        containerStyle={styles.webView}
        style={styles.webView}
        testID={testID}
        textInteractionEnabled
      />
      </Animated.View>
      </GestureDetector>
    );
  },
);

const INPUT_CONNECTION_FRAMES = 30;

async function requestAndroidComposerKeyboard({ nativeEvent }: WebViewMessageEvent, stillWanted: () => boolean) {
  if (!('target' in nativeEvent) || typeof nativeEvent.target !== 'number' || nativeEvent.target <= 0) return;
  const composer = requireOptionalNativeModule<{ showKeyboard?(tag: number): Promise<boolean> }>('CindyComposer');
  for (let frame = 0; frame <= INPUT_CONNECTION_FRAMES; frame += 1) {
    if (await composer?.showKeyboard?.(nativeEvent.target) !== false) return;
    await new Promise(requestAnimationFrame);
    if (!stillWanted()) return;
  }
}

function extensionForMime(mimeType: string): string {
  if (mimeType === 'image/png') return 'png';
  if (mimeType === 'image/gif') return 'gif';
  if (mimeType === 'image/webp') return 'webp';
  if (mimeType === 'image/heic' || mimeType === 'image/heif') return 'heic';
  return 'jpg';
}

async function deleteComposerPastedImageUris(uris: readonly string[]): Promise<void> {
  const FileSystem = await import('expo-file-system/legacy');
  await Promise.all(uris.map((uri) => (
    FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined)
  )));
}

const styles = StyleSheet.create({
  frame: {
    flex: 1,
    minWidth: 0,
    minHeight: COMPOSER_SINGLE_LINE_HEIGHT,
  },
  webView: {
    backgroundColor: 'transparent',
    flex: 1,
  },
});

export const ComposerRichInput = forwardRef<ComposerRichInputHandle, ComposerRichInputProps>(function ComposerRichInput(props, ref) {
  const useNative = nativeComposerAvailable && (nativeComposerEarlyEditsAvailable || !props.preserveEditsBeforeSendClear);
  return useNative ? <ComposerNativeInput {...props} ref={ref} /> : <ComposerWebInput {...props} ref={ref} />;
});
