import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Alert, ScrollView, View } from "react-native";
import {
  Copy,
  Search,
  WrapText,
  ListOrdered,
  ChevronLeft,
  ChevronRight,
  X,
} from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { Text, TextInput } from "@/components/AppText";
import { monoFont, spacing, textStyles, useTheme } from "@/theme";
import { useReadingMultiplier } from "@/theme/ReadingScaleContext";
import { readingLayout } from "@/theme/readingLayout";
import { writeClipboardText } from "@/session/messageActions";
import { PreviewIconButton, PreviewToolbar } from "./PreviewChrome";
import { lowerSearchText } from "./textPreviewPages";

const MAX_LINE_CHARACTERS = 4_096;

export type TextDocumentFindController = {
  open: boolean;
  query: string;
  total: number;
  current: number;
  truncated?: boolean;
  searching?: boolean;
  failed?: boolean;
  activeRow: number | null;
  onToggle(): void;
  onQueryChange(value: string): void;
  onPrevious(): void;
  onNext(): void;
  onClose(): void;
};

export type TextDocumentPage = {
  number: number;
  count: number;
};

export function TextDocumentPreview({
  text,
  lines: linesProp,
  initialLine,
  testID,
  lineNumbers,
  find,
  page,
}: {
  text: string;
  lines?: readonly string[];
  testID?: string;
  initialLine?: number | null;
  lineNumbers?: readonly (number | null)[];
  find?: TextDocumentFindController;
  page?: TextDocumentPage;
}) {
  const { colors } = useTheme();
  const readingMultiplier = useReadingMultiplier();
  const reading = useMemo(() => readingLayout(readingMultiplier), [readingMultiplier]);
  const { t } = useTranslation();
  const [findState, setFindState] = useState({ open: false, scrollNonce: 0 });
  const [query, setQuery] = useState("");
  const [match, setMatch] = useState(0);
  const [wrap, setWrap] = useState(true);
  const [numbers, setNumbers] = useState(true);
  const [copiedNotice, setCopiedNotice] = useState<string | null>(null);
  const list = useRef<LegendListRef>(null);
  const documentEpoch = useRef(0);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (noticeTimer.current) clearTimeout(noticeTimer.current); }, []);
  useLayoutEffect(() => () => { documentEpoch.current += 1; }, [text]);
  const scrollToLine = (index: number) => {
    void list.current?.scrollToIndex({ index, viewPosition: 0.3, animated: false });
  };
  const initialPosition = useRef<{ text: string; line?: number | null } | null>(
    null,
  );
  const { lines, truncated } = useMemo<{ lines: readonly string[]; truncated: boolean }>(
    () => (linesProp ? clipLongPreviewLines(linesProp) : splitTextPreviewLines(text)),
    [linesProp, text],
  );
  const hits = useMemo(() => {
    if (!query || find) return [];
    const needle = lowerSearchText(query);
    if (!needle) return [];
    return lines.flatMap((line, index) =>
      lowerSearchText(line).includes(needle) ? [index] : [],
    );
  }, [find, lines, query]);
  const activeMatch = hits.length ? Math.min(match, hits.length - 1) : 0;
  const jump = (index: number) => {
    if (!hits.length) return;
    const next = ((index % hits.length) + hits.length) % hits.length;
    setMatch(next);
    setFindState((state) => ({ ...state, scrollNonce: state.scrollNonce + 1 }));
  };
  const controller: TextDocumentFindController = find ?? {
    open: findState.open,
    query,
    total: hits.length,
    current: hits.length ? activeMatch + 1 : 0,
    activeRow: findState.open ? (hits[activeMatch] ?? null) : null,
    onToggle: () => setFindState((state) => ({
      open: !state.open,
      scrollNonce: !state.open ? state.scrollNonce + 1 : state.scrollNonce,
    })),
    onQueryChange: (value) => {
      setQuery(value);
      setMatch(0);
      setFindState((state) => ({ ...state, scrollNonce: state.scrollNonce + 1 }));
    },
    onPrevious: () => jump(activeMatch - 1),
    onNext: () => jump(activeMatch + 1),
    onClose: () => {
      setFindState((state) => ({ ...state, open: false }));
      setQuery("");
      setMatch(0);
    },
  };
  const activeRow = controller.activeRow;
  const scrollNonce = find ? 0 : findState.scrollNonce;
  const listExtraData = useMemo(
    () => ({ activeRow, numbers, colors, lineNumbers, readingMultiplier }),
    [activeRow, numbers, colors, lineNumbers, readingMultiplier],
  );
  useEffect(() => {
    if (activeRow == null) return;
    scrollToLine(activeRow);
  }, [activeRow, text, scrollNonce]);
  const reader = (
    <LegendList
      estimatedItemSize={reading.scale(textStyles.bodySmall.lineHeight)}
      ref={list}
      testID={testID}
      data={lines}
      extraData={listExtraData}
      keyExtractor={(_, index) => String(index)}
      onLoad={() => {
        if (activeRow != null) {
          scrollToLine(activeRow);
          return;
        }
        if (
          initialPosition.current?.text === text &&
          initialPosition.current.line === initialLine
        )
          return;
        initialPosition.current = { text, line: initialLine };
        if (initialLine && initialLine > 0 && initialLine <= lines.length)
          scrollToLine(initialLine - 1);
      }}
      contentContainerStyle={{ padding: spacing.md }}
      style={{ flex: 1 }}
      renderItem={({ item, index }) => (
        <View
          style={{
            flexDirection: "row",
            backgroundColor:
              controller.activeRow === index ? colors.surfaceChip : undefined,
          }}
        >
          {numbers ? (
            <Text
              style={[
                textStyles.caption,
                {
                  fontSize: textStyles.caption.fontSize * readingMultiplier,
                  lineHeight: reading.scale(textStyles.caption.lineHeight),
                  color: colors.textTertiary,
                  minWidth: reading.scale(40),
                  paddingRight: spacing.sm,
                  textAlign: "right",
                },
              ]}
            >
              {lineNumbers ? (lineNumbers[index] ?? "") : index + 1}
            </Text>
          ) : null}
          <Text
            selectable
            style={{
              color: colors.textPrimary,
              fontFamily: monoFont,
              fontSize: textStyles.bodySmall.fontSize * readingMultiplier,
              lineHeight: reading.scale(textStyles.bodySmall.lineHeight),
              ...(wrap ? { flex: 1 } : {}),
            }}
          >
            {item || " "}
          </Text>
        </View>
      )}
    />
  );
  return (
    <View style={{ flex: 1 }}>
      <PreviewToolbar>
        <PreviewIconButton
          icon={Search}
          systemImage="magnifyingglass"
          label={t("message.attachmentPreview.find")}
          onPress={controller.onToggle}
        />
        <PreviewIconButton
          icon={WrapText}
          systemImage="arrow.turn.down.left"
          label={t("message.attachmentPreview.wrap")}
          onPress={() => setWrap((value) => !value)}
        />
        <PreviewIconButton
          icon={ListOrdered}
          systemImage="list.number"
          label={t("message.attachmentPreview.lineNumbers")}
          onPress={() => setNumbers((value) => !value)}
        />
        <PreviewIconButton
          icon={Copy}
          systemImage="doc.on.doc"
          label={page ? t("message.attachmentPreview.copyCurrentPage") : t("message.renderer.copyDetailContent")}
          onPress={() => {
            const epoch = documentEpoch.current;
            void writeClipboardText(text).then(
              () => {
                if (epoch !== documentEpoch.current || !page) return;
                if (noticeTimer.current) clearTimeout(noticeTimer.current);
                setCopiedNotice(t("message.attachmentPreview.copyCurrentPageDone", { page: page.number, count: page.count }));
                noticeTimer.current = setTimeout(() => setCopiedNotice(null), 2400);
              },
              () => {
                if (epoch === documentEpoch.current) Alert.alert(t("message.renderer.copyStateFailed"));
              },
            );
          }}
        />
      </PreviewToolbar>
      {copiedNotice ? (
        <Text
          accessibilityLiveRegion="polite"
          style={[textStyles.caption, { paddingHorizontal: spacing.md, paddingBottom: spacing.xs, color: colors.textSecondary }]}
        >
          {copiedNotice}
        </Text>
      ) : null}
      {controller.open ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            paddingLeft: spacing.md,
          }}
        >
          <TextInput
            autoFocus
            value={controller.query}
            onChangeText={controller.onQueryChange}
            placeholder={t("message.attachmentPreview.find")}
            placeholderTextColor={colors.textTertiary}
            style={{
              flex: 1,
              minWidth: 0,
              color: colors.textPrimary,
              minHeight: 48,
            }}
            onSubmitEditing={controller.onNext}
          />
          <Text
            accessibilityRole={!controller.searching && controller.failed ? "alert" : undefined}
            style={[
              textStyles.caption,
              { color: !controller.searching && controller.failed ? colors.errorText : colors.textSecondary },
            ]}
          >
            {controller.searching ? "…" : controller.failed
              ? t("message.attachmentPreview.findFailed")
              : `${controller.current}/${controller.total}${controller.truncated ? "+" : ""}`}
          </Text>
          <PreviewIconButton
            icon={ChevronLeft}
            systemImage="chevron.left"
            label={t("message.attachmentPreview.previous")}
            disabled={!controller.total}
            onPress={controller.onPrevious}
          />
          <PreviewIconButton
            icon={ChevronRight}
            systemImage="chevron.right"
            label={t("message.attachmentPreview.next")}
            disabled={!controller.total}
            onPress={controller.onNext}
          />
          <PreviewIconButton
            icon={X}
            systemImage="xmark"
            label={t("message.attachmentPreview.close")}
            onPress={controller.onClose}
          />
        </View>
      ) : null}
      {truncated ? (
        <Text style={[textStyles.caption, { padding: spacing.sm, color: colors.textSecondary }]}>
          {linesProp
            ? t("files.preview.truncatedLongLines", { limit: MAX_LINE_CHARACTERS })
            : t("groupChat.server.attachmentPreviewTruncated")}
        </Text>
      ) : null}
      {wrap ? (
        reader
      ) : (
        <ScrollView horizontal contentContainerStyle={{ flexGrow: 1 }}>
          {reader}
        </ScrollView>
      )}
    </View>
  );
}

function clipLongPreviewLines(source: readonly string[]): { lines: readonly string[]; truncated: boolean } {
  if (!source.some((line) => line.length > MAX_LINE_CHARACTERS)) return { lines: source, truncated: false };
  return {
    lines: source.map((line) => (line.length > MAX_LINE_CHARACTERS ? line.slice(0, MAX_LINE_CHARACTERS) : line)),
    truncated: true,
  };
}

function splitTextPreviewLines(text: string): { lines: string[]; truncated: boolean } {
  const lines: string[] = [];
  let start = 0;
  let characters = 0;
  while (lines.length < 10_000 && characters < 100_000) {
    const end = text.indexOf('\n', start);
    const lineEnd = end < 0 ? text.length : end > start && text.charCodeAt(end - 1) === 13 ? end - 1 : end;
    const line = text.slice(start, lineEnd);
    const visible = line.slice(0, Math.min(MAX_LINE_CHARACTERS, 100_000 - characters));
    lines.push(visible);
    characters += visible.length;
    start = end < 0 ? text.length : end + 1;
    if (visible.length < line.length) return { lines, truncated: true };
    if (end < 0) return { lines, truncated: false };
  }
  return { lines, truncated: start < text.length };
}
