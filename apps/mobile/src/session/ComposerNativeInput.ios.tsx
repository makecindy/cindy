import { requireNativeView, requireOptionalNativeModule } from "expo";
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef } from "react";
import type { NativeSyntheticEvent, ViewProps } from "react-native";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { useTheme } from '@/theme';
import { File, Paths } from "expo-file-system";
import * as FileSystem from "expo-file-system/legacy";
import type {
  ComposerRichInputProps,
  ComposerRichInputHandle,
} from "./ComposerRichInput";
import {
  composerDocumentProjectedText,
  emptyComposerDocument,
  parseStoredComposerDocument,
  type ComposerDocument,
  type ComposerNode,
} from "./composerDocument";
import {
  nativeComposerNodes,
  composerOffsetToNative,
  nativeSelectionToComposer,
} from "./composerNativeDocument";
import { composerNodesForBoundedPlainTextPaste } from "./composerPaste";
import { COMPOSER_PASTED_IMAGE_FILE_PREFIX } from "./pastedImageAttachment";
import { useIosKeyboardFocusRecovery } from "./useIosKeyboardFocusRecovery";

type Payload = { ack: number; nodes: ReturnType<typeof nativeComposerNodes>; caret?: number };
type NativeHandle = {
  resolveLink(href: string, semantic: object): Promise<void>;
  focus(): Promise<void>;
  blur(): Promise<void>;
  setDocument(document: Payload, offset: number, focus: boolean): Promise<void>;
  detachDraftForSend(text: string, expectedRevision: number): Promise<number | null>;
  detachDraftAfterEdits(text: string, expectedRevision: number): Promise<{
    document: unknown;
    revision: number;
  } | null>;
  insertNodes(
    nodes: Payload["nodes"],
    revision: number,
    start: number,
    length: number,
  ): Promise<boolean>;
};
type Event<T> = NativeSyntheticEvent<T>;
type Props = ViewProps & {
  ref?: React.Ref<NativeHandle>;
  colorScheme: string;
  document: Payload;
  editable: boolean;
  placeholder: string;
  textColor: string;
  caretColor: string;
  placeholderColor: string;
  chipColor: string;
  inputLabel: string;
  inputHint: string;
  inputID?: string;
  trackCaretPosition?: boolean;
  onDocumentChange(event: Event<{ document: unknown; revision: number }>): void;
  onSelectionChange(
    event: Event<{ start: number; end: number; revision: number; caret?: { x: number; y: number }; typing?: boolean }>,
  ): void;
  onFocusChange(event: Event<{ focused: boolean }>): void;
  onContentHeight(event: Event<{ height: number }>): void;
  onScrollEdge(event: Event<{ atTop: boolean; atBottom: boolean }>): void;
  onPasteText(
    event: Event<{
      text: string;
      revision: number;
      start: number;
      length: number;
    }>,
  ): void;
  onPasteImages(event: Event<{ images: string[] }>): void;
};
const nativeComposerModule = requireOptionalNativeModule<{
  available?: boolean;
  keyboardRecovery?: boolean;
  detachDraftForSend?: boolean;
  detachDraftAfterEdits?: boolean;
  caretPosition?: boolean;
}>("CindyComposer");
export const nativeComposerAvailable = !!nativeComposerModule;
export const nativeComposerEarlyEditsAvailable = nativeComposerModule?.detachDraftAfterEdits === true;
const nativeKeyboardRecoveryAvailable =
  nativeComposerModule?.keyboardRecovery === true;
const NativeInput = nativeComposerAvailable
  ? requireNativeView<Props>("CindyComposer")
  : null;

export const ComposerNativeInput = forwardRef<
  ComposerRichInputHandle,
  ComposerRichInputProps
>(function ComposerNativeInput(props, ref) {
  const { mode } = useTheme();
  const native = useRef<NativeHandle>(null);
  const current = useRef(props.document);
  const revision = useRef(0);
  const initialEnd = props.document.nodes.reduce((length, node) => length + (node.type === 'text' ? node.text.length : 1), 0);
  const selection = useRef({ start: initialEnd, end: initialEnd });
  const rememberedSelection = useRef<{ draft: string; start: number; end: number } | null>(null);
  const mounted = useRef(true);
  const pendingImages = useRef(new Set<string>());
  const onChangeDocumentRef = useRef(props.onChangeDocument);
  onChangeDocumentRef.current = props.onChangeDocument;
  const onBlurRef = useRef(props.onBlur);
  onBlurRef.current = props.onBlur;
  const keyboardRecovery = useIosKeyboardFocusRecovery({
    enabled: !nativeKeyboardRecoveryAvailable,
    editable: props.editable !== false,
    blur: () => { void native.current?.blur(); },
    focus: () => { void native.current?.focus(); },
    onBlurFallback: () => onBlurRef.current?.(),
  });
  const keyboardRecoveryRef = useRef(keyboardRecovery);
  keyboardRecoveryRef.current = keyboardRecovery;
  current.current = props.document;
  const payload = (document: ComposerDocument): Payload => ({
    ack: revision.current,
    nodes: nativeComposerNodes(document),
  });
  const { animatedHeight, height } = props;
  const animatedStyle = useAnimatedStyle(() => ({
    height: animatedHeight?.value ?? height,
  }));
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const uri of pendingImages.current)
        void FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
      pendingImages.current.clear();
    };
  }, []);
  useImperativeHandle(ref, () => ({
    ...(nativeComposerEarlyEditsAvailable ? {
      captureDraftDetachForSend(expected: ComposerDocument) {
        const editor = native.current;
        const expectedRevision = revision.current;
        const text = composerDocumentProjectedText(expected);
        return async () => {
          const detached = await editor?.detachDraftAfterEdits(text, expectedRevision);
          if (!detached) return false;
          if (mounted.current && revision.current < detached.revision) {
            const document = parseStoredComposerDocument(detached.document);
            if (!document) return false;
            rememberedSelection.current = null;
            revision.current = detached.revision;
            current.current = document;
            onChangeDocumentRef.current(document);
          }
          return true;
        };
      },
    } : {}),
    ...(nativeComposerModule?.detachDraftForSend === true ? {
      async detachDraftForSend(expected: ComposerDocument) {
        const acknowledged = await native.current?.detachDraftForSend(
          composerDocumentProjectedText(expected), revision.current,
        );
        if (typeof acknowledged !== 'number') return false;
        if (mounted.current && revision.current < acknowledged) {
          const empty = emptyComposerDocument();
          revision.current = acknowledged;
          current.current = empty;
          onChangeDocumentRef.current(empty);
        }
        return true;
      },
    } : {}),
    getSelection(draft) {
      const remembered = rememberedSelection.current;
      if (remembered?.draft === draft)
        return { start: remembered.start, end: remembered.end };
      if (draft !== composerDocumentProjectedText(current.current))
        return { start: draft.length, end: draft.length };
      return nativeSelectionToComposer(
        current.current,
        selection.current.start,
        selection.current.end,
      );
    },
    rememberSelection(draft, value) {
      rememberedSelection.current = { draft, ...value };
    },
    focus() {
      if (!keyboardRecoveryRef.current.recoverIfNeeded()) {
        void native.current?.focus();
      }
    },
    blur() {
      keyboardRecoveryRef.current.reset();
      void native.current?.blur();
    },
    applyDocumentAndSetSelectionToEnd(document) {
      rememberedSelection.current = null;
      void native.current?.setDocument(
        payload(document),
        document.nodes.reduce(
          (n, node) => n + (node.type === "text" ? node.text.length : 1),
          0,
        ),
        true,
      );
    },
    applyDocumentAndFocusSelection(document, offset) {
      rememberedSelection.current = null;
      void native.current?.setDocument(
        payload(document),
        composerOffsetToNative(document, offset),
        true,
      );
    },
    applyDocumentAndSetSelection(document, offset) {
      rememberedSelection.current = null;
      void native.current?.setDocument(
        payload(document),
        composerOffsetToNative(document, offset),
        false,
      );
    },
    insertNode(node: ComposerNode) {
      void native.current?.insertNodes(
        nativeComposerNodes({ version: 1, nodes: [node] }),
        -1,
        -1,
        0,
      );
    },
  }), []);
  const remembered = rememberedSelection.current;
  const caret = remembered && remembered.draft === composerDocumentProjectedText(props.document)
    ? composerOffsetToNative(props.document, remembered.end) : undefined;
  const ack = revision.current;
  const documentPayload = useMemo<Payload>(() => ({
    ack,
    nodes: nativeComposerNodes(props.document),
    ...(caret === undefined ? {} : { caret }),
  }), [ack, caret, props.document]);
  if (!NativeInput) return null;
  return (
    <Animated.View
      onTouchCancel={keyboardRecovery.onTouchCancel}
      onTouchEnd={keyboardRecovery.onTouchEnd}
      onTouchStart={keyboardRecovery.onTouchStart}
      style={[{ width: "100%", opacity: props.hidden ? 0 : 1 }, animatedStyle]}
    >
      <NativeInput
        ref={native}
        style={{ flex: 1 }}
        colorScheme={mode}
        document={documentPayload}
        editable={props.editable !== false}
        placeholder={props.placeholder}
        inputHint={props.accessibilityHint ?? ""}
        inputLabel={props.accessibilityLabel}
        inputID={props.testID}
        {...(nativeComposerModule?.caretPosition ? {
          trackCaretPosition: !!props.onCaretPosition && !props.hidden && !props.caretHidden,
        } : {})}
        textColor={props.theme.text}
        caretColor={props.caretHidden ? "transparent" : props.theme.focus}
        chipColor={props.theme.chip}
        placeholderColor={props.theme.placeholder}
        onDocumentChange={({ nativeEvent }) => {
          const document = parseStoredComposerDocument(nativeEvent.document);
          if (!document || nativeEvent.revision <= revision.current) return;
          rememberedSelection.current = null;
          revision.current = nativeEvent.revision;
          current.current = document;
          props.onChangeDocument(document);
        }}
        onSelectionChange={({ nativeEvent }) => {
          if (nativeEvent.revision < revision.current) return;
          selection.current = { start: nativeEvent.start, end: nativeEvent.end };
          if (nativeEvent.caret && !props.hidden && !props.caretHidden) {
            props.onCaretPosition?.(nativeEvent.caret, nativeEvent.typing === true);
          }
        }}
        onFocusChange={({ nativeEvent }) => {
          if (nativeEvent.focused) {
            keyboardRecovery.onFocus();
            props.onFocus?.();
          } else if (!keyboardRecovery.onBlur()) {
            props.onBlur?.();
          }
        }}
        onContentHeight={({ nativeEvent }) =>
          props.onHeightChange?.(nativeEvent.height)
        }
        onScrollEdge={({ nativeEvent }) =>
          props.onScrollEdgeChange?.({ atTop: nativeEvent.atTop, atBottom: nativeEvent.atBottom })
        }
        onPasteText={({ nativeEvent }) => {
          const nodes = composerNodesForBoundedPlainTextPaste(nativeEvent.text);
          if (nodes)
            void native.current
              ?.insertNodes(
                nativeComposerNodes({ version: 1, nodes }),
                nativeEvent.revision,
                nativeEvent.start,
                nativeEvent.length,
              )
              .then((inserted) => {
                if (!inserted || !props.resolveSessionLinkLabel) return;
                for (const node of nodes) {
                  if (node.type !== "session-link" || node.titled) continue;
                  void props
                    .resolveSessionLinkLabel(node.href)
                    .then((semantic) => {
                      if (semantic && mounted.current)
                        void native.current?.resolveLink(node.href, semantic);
                    })
                    .catch(() => {});
                }
              });
        }}
        onPasteImages={({ nativeEvent }) => {
          const images = nativeEvent.images;
          if (!images.length || !props.onPasteImages) return;
          props.onPasteImagesLoading?.(images.length);
          void (async () => {
            const uris: string[] = [];
            try {
              for (const base64 of images) {
                const file = new File(
                  Paths.cache,
                  `${COMPOSER_PASTED_IMAGE_FILE_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2)}.png`,
                );
                pendingImages.current.add(file.uri);
                uris.push(file.uri);
                await FileSystem.writeAsStringAsync(file.uri, base64, {
                  encoding: FileSystem.EncodingType.Base64,
                });
              }
              if (!mounted.current || !props.onPasteImages)
                throw new Error("paste cancelled");
              for (const uri of uris) pendingImages.current.delete(uri);
              props.onPasteImages(uris);
            } catch {
              for (const uri of uris) {
                pendingImages.current.delete(uri);
                void FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
              }
              if (mounted.current) props.onPasteImagesLoadFailed?.();
            }
          })();
        }}
      />
    </Animated.View>
  );
});
