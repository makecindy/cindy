import {
  Mail,
  CalendarDays,
  Folder,
  ChartColumn,
  Check,
  Info,
  Clock,
  MapPin,
  Coffee,
  Image,
  Users,
  Star,
  Plus,
  X,
  Maximize2,
  ExternalLink,
  ChevronDown,
} from "lucide-react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  Fragment,
  Suspense,
  lazy,
  cloneElement,
  createContext,
  createElement,
  isValidElement,
  type ReactElement,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useEffect,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  View,
  AppState,
  Pressable,
  Switch,
  StyleSheet,
  Modal,
  Linking,
  ScrollView,
  type GestureResponderEvent,
  type ViewStyle,
  type TextStyle,
  type StyleProp,
} from "react-native";
import { Text, TextInput } from "@/components/AppText";
import Svg, {
  Path,
  Rect,
  Ellipse,
  Polygon,
  Polyline,
  Line,
  Circle,
  Text as SvgText,
} from "react-native-svg";
import { useTranslation } from "react-i18next";
import { useAuth } from "@/auth/AuthContext";
import {
  useTheme,
  useThemedStyles,
  spacing,
  radius,
  textStyles,
  fontWeight,
  iconSize,
  iconStroke,
  type ThemeColors,
} from "@/theme";
import {
  splitRichAnswer,
  type RichValues,
  richVisualStyle,
  richColor,
  richVector,
  RichAnswerStream,
  RichSubmissionController,
  RichCallController,
  richSendPreview,
  richCallPreview,
  richCallOptions,
  richTableColumns,
  richTableRows,
  richSteps,
  richDisplay,
  richAwaitedResults,
  richReadsAwaited,
  type RichCallIssue,
  type RichCallRequest,
  type RichData,
  type RichStepStatus,
  RICH_EXPRESSION_ARGUMENT_LIMIT,
  type RichSendIssue,
  RichInteractionMemory,
  richAction,
  richChart,
  richLinePlot,
  richWithWidth,
  richLaidOut,
  richShownLayout,
  richHidden,
  richResolvedValues,
  richCalculationUnavailable,
  richLabel,
  richMarkdown,
  richNumber,
  richOptions,
  richRange,
  richString,
  type RichNode,
  type RichPalette,
  richNumberInput,
  richRepeat,
  richRepeatScope,
  richOpenTarget,
  richSafeUrl,
  richMediaSource,
  richMarksValue,
} from "@cindy/maker-shared/rich-answer";

import { useSessionQuickSend } from './SessionQuickSendContext';
import { useSessionPluginCall } from './SessionPluginCallContext';
import type { ChatFilePathContextValue } from './chatFilePathContext';

/** Answer colors are Cindy theme colors; the model only names a role. */
const richPalette = (colors: ThemeColors): RichPalette => ({
  primary: colors.textPrimary,
  secondary: colors.textSecondary,
  tertiary: colors.textTertiary,
  success: colors.statusDone,
  warning: colors.warningFg,
  danger: colors.statusError,
  border: colors.border,
});

const answerIcons = {
  mail: Mail,
  calendar: CalendarDays,
  folder: Folder,
  chart: ChartColumn,
  check: Check,
  info: Info,
  clock: Clock,
  location: MapPin,
  coffee: Coffee,
  image: Image,
  users: Users,
  star: Star,
};

const memory = new RichInteractionMemory({
  async read() {
    return AsyncStorage.getItem("cindy.richAnswer.viewState.v1");
  },
  async write(value) {
    await AsyncStorage.setItem("cindy.richAnswer.viewState.v1", value);
  },
});

export const RichAnswerComparisonLayouts = createContext<Map<string, { source: string; width: number }> | null>(null);

export function richAnswerComparisonLayoutKey(message: { sessionId: string; id: string }, partKey: number): string {
  return JSON.stringify([message.sessionId, message.id, partKey]);
}

/** Click-time copy: an export never changes the conversation's local controls. */
export function snapshotRichAnswerValues(
  source: string,
  scope: {
    userId: string | undefined;
    origin: Pick<ChatFilePathContextValue, 'deviceId' | 'sessionId'> | null;
    messageKey: string;
  },
  readWidth?: (partKey: number, source: string) => number | undefined,
): Readonly<Record<number, RichValues>> {
  const stateKey = `${scope.userId ?? 'signed-out'}:${scope.origin?.deviceId ?? ''}:${scope.origin?.sessionId ?? ''}:${scope.messageKey}`;
  return Object.fromEntries(
    splitRichAnswer(source)
      .filter((part) => part.kind === "rich")
      .map((part) => [part.key, richWithWidth({ ...memory.get(`${stateKey}:${part.key}`) }, readWidth?.(part.key, part.source))]),
  );
}

const submissions = new RichSubmissionController(memory);
const calls = new RichCallController(memory);

/** Plugin call button: only an explicit tap runs it, on the computer that runs the task. */
function RichCallAction({ node, request, issue, stateKey, receiptKey, ready, buttonTextStyle }: {
  node: RichNode; request?: RichCallRequest; issue?: RichCallIssue; stateKey: string; receiptKey: string; ready: boolean;
  buttonTextStyle: TextStyle;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const caller = useSessionPluginCall();
  const state = useSyncExternalStore(calls.subscribe, () => calls.state(receiptKey, request));
  const { result, once } = richCallOptions(node);
  const busy = state.status === "calling";
  const spent = once && state.status === "done";
  const disabled = !ready || !caller || !request || busy || spent;
  return <View style={styles.stack}>
    <Pressable accessibilityRole="button" accessibilityState={{ disabled, busy }} disabled={disabled}
      style={[styles.button, disabled && styles.disabled]}
      onPress={() => { if (!disabled && request && caller) void calls.call(receiptKey, { stateKey, result, once }, request, caller); }}>
      <Text style={buttonTextStyle}>{busy ? t("message.richAnswer.calling") : spent ? t("message.richAnswer.callDone")
        : richString(node, "label", richString(node, "text")) || t("message.richAnswer.run")}</Text>
    </Pressable>
    {ready && caller && issue ? <Text style={styles.caption} accessibilityLiveRegion="polite">
      {t(`message.richAnswer.${issue}`, { limit: RICH_EXPRESSION_ARGUMENT_LIMIT })}
    </Text> : null}
    {state.status === "failed" || state.errorCode ? <Text accessibilityRole="alert" style={styles.caption}>
      {state.error || t(`message.richAnswer.${state.errorCode ?? "callFailed"}`)}
    </Text> : null}
  </View>;
}
function cellOf(row: RichData, key: string): RichData | undefined {
  return row && typeof row === "object" && !Array.isArray(row) && Object.prototype.hasOwnProperty.call(row, key)
    ? (row as Record<string, RichData>)[key] : undefined;
}
function displayValue(v: RichData | undefined): string {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : "";
}
/** Long messages (annotation coordinates, pasted lists) fold to four lines; the full
 * text stays one tap away, so the user still sees exactly what will be sent. */
function RichSendPreview({ text }: { text: string }) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const [open, setOpen] = useState(false);
  const [foldable, setFoldable] = useState(false);
  return <View style={styles.sendPreview}>
    {/* A clamped Text reports its lines differently per platform; an invisible full copy
        gives the real line count at the current width. */}
    <Text style={[styles.caption, styles.sendPreviewMeasure]} accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      onTextLayout={(event) => setFoldable(event.nativeEvent.lines.length > 4)}>{text}</Text>
    <Text style={styles.caption} numberOfLines={open ? undefined : 4}>{text}</Text>
    {foldable || open ? <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} hitSlop={8}
      onPress={() => setOpen((value) => !value)} style={styles.sendPreviewToggle}>
      <Text style={styles.sendPreviewToggleText}>{open ? t("message.richAnswer.showLess") : t("message.richAnswer.showMore")}</Text>
    </Pressable> : null}
  </View>;
}

function RichSendAction({ node, text, issue, receiptKey, ready, style, buttonTextStyle }: {
  node: RichNode; text?: string; issue?: RichSendIssue; receiptKey: string; ready: boolean;
  style?: StyleProp<ViewStyle>; buttonTextStyle: TextStyle;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const sender = useSessionQuickSend();
  const status = useSyncExternalStore(submissions.subscribe, () => submissions.status(receiptKey, text));
  const disabled = !ready || !sender || !text || status === 'sending' || status === 'sent';
  return <View style={[styles.stack, style]}>
    {text ? <RichSendPreview text={text} /> : null}
    <Pressable accessibilityRole="button" accessibilityState={{ disabled, busy: status === 'sending' }} disabled={disabled}
      style={styles.button}
      onPress={() => { if (!disabled) void submissions.submit(receiptKey, text, sender); }}>
      <Text style={buttonTextStyle}>{status === 'sending' ? t('message.richAnswer.sending') : status === 'sent' ? t('message.richAnswer.sent') : richString(node, 'label', richString(node, 'text')) || t('message.richAnswer.send')}</Text>
    </Pressable>
    {ready && sender && issue ? <Text style={styles.caption} accessibilityLiveRegion="polite">
      {t(`message.richAnswer.${issue}`, { limit: RICH_EXPRESSION_ARGUMENT_LIMIT })}
    </Text> : null}
    {status === 'failed' ? <Text accessibilityRole="alert" style={styles.caption}>{t('message.richAnswer.sendFailed')}</Text> : null}
  </View>;
}
// The canvas (and its gesture library) loads only when an answer actually contains one.
const SHOWN_LAYOUT_KINDS = new Set(["stack", "row", "grid", "group", "tabs"]);
const RichAnnotate = lazy(async () => ({ default: (await import("./RichAnnotate")).RichAnnotate }));
// The select menu needs the native menu module; it loads only when an answer has a select.
const RichSelectMenu = lazy(async () => ({ default: (await import("./RichSelectMenu")).RichSelectMenu }));
type Props = {
  source: string;
  complete: boolean;
  stateKey: string;
  comparisonLayoutKey?: string;
  renderMedia?: (node: RichNode, visible: boolean) => ReactNode;
  /** Turns an answer image source into a URL an Image can load (same rules as answer media). */
  resolveImageUrl?: (raw: string) => string | null;
  /** Fetches a task file or managed image from the computer; returns a loadable address. */
  loadImage?: (url: string, signal: AbortSignal) => Promise<string>;
  renderMarkdown: (source: string, id: string, visible: boolean) => ReactNode;
};
export function RichAnswer(props: Props) {
  const { user } = useAuth();
  const key = `${user?.id ?? "signed-out"}:${props.stateKey}`;
  return <RichDocumentView {...props} key={key} stateKey={key} />;
}
function RichDocumentView({
  source,
  complete,
  stateKey,
  comparisonLayoutKey,
  renderMarkdown,
  renderMedia,
  resolveImageUrl,
  loadImage,
}: Props) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const palette = richPalette(colors);
  const [rootWidth, setRootWidth] = useState(0);
  const comparisonLayouts = useContext(RichAnswerComparisonLayouts);
  useLayoutEffect(() => {
    if (!comparisonLayouts || !comparisonLayoutKey || rootWidth <= 0) return;
    const layout = { source, width: rootWidth };
    comparisonLayouts.set(comparisonLayoutKey, layout);
    return () => {
      if (comparisonLayouts.get(comparisonLayoutKey) === layout) comparisonLayouts.delete(comparisonLayoutKey);
    };
  }, [comparisonLayouts, comparisonLayoutKey, rootWidth, source]);
  const baseStyles = useThemedStyles(makeStyles);
  const styles = baseStyles;
  const parser = useRef(new RichAnswerStream());
  const doc = useMemo(
    () => parser.current.update(source, complete),
    [source, complete],
  );
  const edited = useSyncExternalStore(memory.subscribe, () =>
    memory.get(stateKey),
  );
  useEffect(() => {
    void memory.load();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") void memory.flush();
    });
    return () => {
      subscription.remove();
      void memory.flush();
    };
  }, []);
  // Answers read the width they actually have as $width (split view, folded screen, rotation).
  const rootValues = richResolvedValues(doc, richWithWidth(edited, rootWidth));
  const awaited = richAwaitedResults(doc, rootValues);
  const [sheetWidth, setSheetWidth] = useState(0);
  // Layout props may depend on $width; a node the answer hides at this width is left out.
  const nodeAt = (id: string, values: RichValues): RichNode | undefined => {
    const found = doc.nodes.get(id);
    return found && richLaidOut(found, values);
  };
  // The full-screen copy keeps only which part (and which list item) it shows; values are
  // rebuilt from the live answer state each render, so edits there and inline stay in step.
  const [expanded, setExpanded] = useState<{ id: string; scope: RichValues; path: string } | null>(null);
  const change = (key: string, value: RichData) => {
    memory.set(stateKey, { [key]: value });
  };
  const apply = (node: RichNode, values: RichValues) => {
    memory.set(stateKey, richAction(node, values));
  };
  // `values` carries a repeat item's scope; `path` keeps per-item click receipts apart.
  const render = (id: string, inherited: TextStyle = {}, visible = true, values: RichValues = rootValues, path = ""): ReactNode => {
    const node = nodeAt(id, values);
    if (!node || richHidden(node)) return null;
    const visual = richVisualStyle(node, palette);
    const textStyle: TextStyle = { ...inherited };
    const viewStyle: { -readonly [K in keyof ViewStyle]: ViewStyle[K] } = {};
    for (const [key, value] of Object.entries(visual)) {
      if (
        [
          "color",
          "fontSize",
          "fontWeight",
          "fontFamily",
          "fontStyle",
          "lineHeight",
          "letterSpacing",
          "textAlign",
          "textDecorationLine",
        ].includes(key)
      )
        (textStyle as Record<string, unknown>)[key] = value;
      else (viewStyle as Record<string, unknown>)[key] = value;
    }
    if (["image", "video", "audio"].includes(node.kind)) {
      delete viewStyle.height;
      delete viewStyle.minHeight;
      delete viewStyle.maxHeight;
    }
    // Answers written on a desktop are read here too: fixed widths stay within the screen.
    if (typeof viewStyle.width === "number" && viewStyle.maxWidth === undefined)
      viewStyle.maxWidth = "100%";
    if (typeof viewStyle.minWidth === "number")
      viewStyle.minWidth = rootWidth
        ? Math.min(viewStyle.minWidth, rootWidth)
        : undefined;
    const content = renderContent(id, textStyle, visible, values, path);
    const result = node.props.expand === true && isValidElement(content) ? (
      <View>
        {content}
        <Pressable accessibilityRole="button" accessibilityLabel={t("message.richAnswer.expand")} hitSlop={8}
          onPress={() => setExpanded({ id, path, scope: Object.fromEntries(Object.entries(values).filter(([key, v]) => rootValues[key] !== v)) })} style={styles.expandButton}>
          <Maximize2 size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.textSecondary} accessible={false} />
          <Text style={styles.caption}>{t("message.richAnswer.expand")}</Text>
        </Pressable>
      </View>
    ) : content;
    if (!isValidElement(result)) return result;
    const element = result as ReactElement<{
      style?: StyleProp<ViewStyle | TextStyle>;
    }>;
    return cloneElement(element, {
      style: [element.props.style, viewStyle],
    });
  };
  const renderContent = (id: string, textStyle: TextStyle, visible: boolean, values: RichValues, path: string): ReactNode => {
    const styledText = (base: TextStyle): TextStyle => {
      const size = Number(textStyle.fontSize ?? base.fontSize);
      const line = textStyle.lineHeight;
      return {
        ...base,
        ...textStyle,
        lineHeight:
          line === undefined
            ? (size * Number(base.lineHeight)) / Number(base.fontSize)
            : line <= 4
              ? size * line
              : line,
      };
    };
    const styles = {
      ...baseStyles,
      text: styledText(baseStyles.text),
      heading: styledText(baseStyles.heading),
      caption: styledText(baseStyles.caption),
      iconTitle: styledText(baseStyles.iconTitle),
      statValue: styledText(baseStyles.statValue),
      buttonText: styledText(baseStyles.buttonText),
      input: styledText(baseStyles.input),
    };
    const button = (label: string, action: () => void, selected?: boolean) => (
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected }}
        onPress={action}
        style={[styles.button, selected && styles.selected]}
      >
        <Text style={styles.buttonText}>{label}</Text>
      </Pressable>
    );
    const found = nodeAt(id, values);
    if (!found || richHidden(found)) return null;
    // Hidden children give up their column, tab and width ratio.
    const node = SHOWN_LAYOUT_KINDS.has(found.kind) ? richShownLayout(found, (child) => {
      const shown = nodeAt(child, values);
      return !!shown && richHidden(shown);
    }) : found;
    // Parts showing a plugin result appear once the user has run its call.
    if (richReadsAwaited(node, awaited)) return null;
    if (richCalculationUnavailable(node, values))
      return (
        <Text style={styles.caption}>
          {complete ? t("message.richAnswer.calculationUnavailable") : "…"}
        </Text>
      );
    const bind = richString(node, "bind", id),
      label = richString(node, "label");
    const selected = node.kind === "tabs"
      ? node.children.includes(String(values[bind])) ? String(values[bind]) : node.children[0]
      : undefined;
    // Hidden controls retain their mounted state. Media preparation follows the
    // entire ancestor path, including nested layouts and expanded inner details.
    const childVisible = (child: string) => visible && (node.kind === "details"
      ? Boolean(values[bind]) : node.kind === "tabs" ? selected === child : true);
    const children = node.children.map((child) => (
      <Fragment key={child}>{render(child, textStyle, childVisible(child), values, path)}</Fragment>
    ));
    if (["image", "video", "audio"].includes(node.kind) && renderMedia) {
      // A source read from data (e.g. a plugin's processed image) renders once it resolves.
      const dynamic = node.props.src !== null && typeof node.props.src === "object";
      const src = dynamic ? richMediaSource(node, values) : null;
      if (dynamic && !src) return null;
      return (
        <View style={styles.content}>
          {renderMedia(dynamic ? { ...node, props: { ...node.props, src } } : node, visible)}
          {richString(node, "caption") ? (
            <Text style={styles.caption}>{richString(node, "caption")}</Text>
          ) : null}
        </View>
      );
    }
    const md = richMarkdown(node);
    if (md !== null)
      return (
        <View style={styles.content}>
          {renderMarkdown(md, id, visible)}
          {richString(node, "caption") ? (
            <Text style={styles.caption}>{richString(node, "caption")}</Text>
          ) : null}
        </View>
      );
    switch (node.kind) {
      case "svg":
        return <AnswerVector node={node} palette={palette} />;
      case "text":
      case "heading":
        return (
          <Text
            selectable
            style={node.kind === "heading" ? styles.heading : styles.text}
          >
            {richLabel(node, values)}
          </Text>
        );
      case "icon": {
        const name = richString(node, "name");
        const Icon = Object.prototype.hasOwnProperty.call(answerIcons, name)
          ? answerIcons[name as keyof typeof answerIcons]
          : Info;
        return (
          <View style={styles.iconRow}>
            <Icon
              size={richNumber(node, "size", iconSize.action)}
              strokeWidth={richNumber(node, "strokeWidth", iconStroke.thin)}
              color={textStyle.color ?? colors.textPrimary}
              accessible={false}
            />
            <View style={styles.iconBody}>
              <Text style={styles.iconTitle}>{label || name}</Text>
              {richString(node, "text") ? (
                <Text style={styles.text}>{richString(node, "text")}</Text>
              ) : null}
            </View>
          </View>
        );
      }
      case "divider":
        return <View style={styles.divider} />;
      case "stack":
      case "group":
        return <View style={styles.stack}>{children}</View>;
      case "row":
      case "grid":
        return (
          <AnswerLayout
            node={node}
            palette={palette}
            renderChild={(child) => render(child, textStyle, childVisible(child), values, path)}
          />
        );
      case "stat":
        return (
          <View style={styles.stat}>
            <Text style={styles.caption}>{label}</Text>
            <Text selectable style={styles.statValue}>
              {richLabel(node, values)}
            </Text>
          </View>
        );
      case "input": {
        const type = richString(node, "type");
        return (
          <View style={styles.stack}>
            <Text style={styles.text}>{label}</Text>
            <TextInput
              accessibilityLabel={label}
              value={displayValue(values[bind])}
              onChangeText={(v) => change(bind, type === "number" ? richNumberInput(v) : v)}
              maxLength={4096}
              multiline={type === "textarea"}
              keyboardType={type === "number" ? "decimal-pad" : "default"}
              placeholder={richString(node, "placeholder") || (type === "date" ? "YYYY-MM-DD" : "")}
              placeholderTextColor={colors.textPlaceholder}
              style={[styles.input, type === "textarea" && styles.textarea]}
            />
          </View>
        );
      }
      case "range":
        return (
          <View>
            <View style={styles.labelRow}>
              <Text style={styles.text}>{label}</Text>
              <Text style={styles.text}>
                {richRange(node, values[bind]).value}
                {richString(node, "suffix")}
              </Text>
            </View>
            <AnswerRange
              node={node}
              value={values[bind]}
              onChange={(v) => change(bind, v)}
            />
          </View>
        );
      case "check":
        return (
          <View style={styles.labelRow}>
            <Text style={[styles.text, styles.content]}>
              {label || richString(node, "text")}
            </Text>
            <Switch
              accessibilityLabel={label}
              value={Boolean(values[bind])}
              onValueChange={(v) => change(bind, v)}
              trackColor={{
                false: colors.borderStrong,
                true: colors.textSecondary,
              }}
            />
          </View>
        );
      case "select": {
        const options = richOptions(node);
        const chips = (
          <View style={styles.stack}>
            <Text style={styles.text}>{label}</Text>
            <View style={styles.row}>
              {options.map((option) => (
                <Fragment key={option.value}>
                  {button(option.label, () => change(bind, option.value), values[bind] === option.value)}
                </Fragment>
              ))}
            </View>
          </View>
        );
        return (
          <Suspense fallback={null}>
            <RichSelectMenu label={label} placeholder={richString(node, "placeholder", label)} options={options}
              value={values[bind]} onChange={(value) => change(bind, value)}
              textStyle={styles.text} buttonTextStyle={styles.buttonText} fallback={chips} />
          </Suspense>
        );
      }
      case "button":
        if (Object.prototype.hasOwnProperty.call(node.props, "open")) {
          const url = richOpenTarget(node, values);
          return (
            <Pressable accessibilityRole="link" accessibilityState={{ disabled: !url }} disabled={!url}
              onPress={() => { if (url) void Linking.openURL(url).catch(() => undefined); }}
              style={[styles.button, styles.linkButton, !url && styles.disabled]}>
              <Text style={styles.buttonText}>{label || richString(node, "text") || t("message.richAnswer.open")}</Text>
              <ExternalLink size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.textSecondary} accessible={false} />
            </Pressable>
          );
        }
        if (Object.prototype.hasOwnProperty.call(node.props, "call"))
          return <RichCallAction node={node} {...richCallPreview(node, values)} stateKey={stateKey} receiptKey={`${stateKey}:call:${id}${path}`} ready={complete && !doc.issues} buttonTextStyle={styles.buttonText} />;
        if (Object.prototype.hasOwnProperty.call(node.props, 'send'))
          return <RichSendAction node={node} {...richSendPreview(node, values)} receiptKey={`${stateKey}:sent:${id}${path}`} ready={complete && !doc.issues} buttonTextStyle={styles.buttonText} />;
        return button(label || richString(node, "text"), () => apply(node, values));
      case "form":
        if (Object.prototype.hasOwnProperty.call(node.props, "call"))
          return <View style={styles.stack}>{children}<RichCallAction node={node} {...richCallPreview(node, values)} stateKey={stateKey} receiptKey={`${stateKey}:call:${id}${path}`} ready={complete && !doc.issues} buttonTextStyle={styles.buttonText} /></View>;
        if (Object.prototype.hasOwnProperty.call(node.props, 'send'))
          return <View style={styles.stack}>{children}<RichSendAction node={node} {...richSendPreview(node, values)} receiptKey={`${stateKey}:sent:${id}${path}`} ready={complete && !doc.issues} buttonTextStyle={styles.buttonText} /></View>;
        return (
          <View style={styles.stack}>
            {children}
            {label ? button(label, () => apply(node, values)) : null}
          </View>
        );
      case "details":
        return (
          <View style={styles.stack}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: Boolean(values[bind]) }}
              onPress={() => change(bind, !values[bind])}
              style={styles.disclosure}
            >
              <Text style={styles.buttonText}>{label}</Text>
              <View style={values[bind] ? styles.disclosureOpen : undefined}>
                <ChevronDown size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.textSecondary} accessible={false} />
              </View>
            </Pressable>
            <View style={!values[bind] ? styles.hidden : undefined}>
              {children}
            </View>
          </View>
        );
      case "tabs": {
        return (
          <View style={styles.stack}>
            <View style={styles.row}>
              {node.children.map((child) => (
                <Fragment key={child}>
                  {button(
                    richString(doc.nodes.get(child)!, "label", child),
                    () => change(bind, child),
                    selected === child,
                  )}
                </Fragment>
              ))}
            </View>
            {node.children.map((child) => (
              <View
                key={child}
                style={selected !== child ? styles.hidden : undefined}
              >
                {render(child, textStyle, childVisible(child))}
              </View>
            ))}
          </View>
        );
      }
      case "repeat": {
        const { items, as } = richRepeat(node, values);
        if (!items.length) return label ? <Text style={styles.caption}>{richString(node, "empty") || label}</Text> : null;
        return (
          <View style={[styles.stack, styles.repeat]}>
            {label ? <Text style={[styles.text, styles.medium]}>{label}</Text> : null}
            {items.map((item, index) => {
              const scope = richRepeatScope(values, as, item, index, items.length);
              return (
                <View key={index} style={styles.stack}>
                  {node.children.map((child) => (
                    <Fragment key={child}>{render(child, textStyle, visible, scope, `${path}#${index}`)}</Fragment>
                  ))}
                </View>
              );
            })}
          </View>
        );
      }
      case "annotate": {
        const raw = richMediaSource(node, values);
        return <Suspense fallback={null}><RichAnnotate node={node} load={loadImage} url={raw ? (resolveImageUrl ? resolveImageUrl(raw) : /^https?:\/\//i.test(raw) ? raw : null) : null}
          value={values[bind]} onChange={(marks) => change(bind, richMarksValue(marks))} /></Suspense>;
      }
      case "badge":
        // The row wrapper keeps the pill content-sized while following its container's
        // alignment (start in a plain stack, end under a right-aligned amount).
        return (
          <View style={styles.badgeLine}>
            <View style={styles.badge}>
              <Text style={[styles.badgeText, textStyle.color ? { color: textStyle.color } : null]}>{richLabel(node, values)}</Text>
            </View>
          </View>
        );
      case "steps": {
        const steps = richSteps(node, values);
        const mark = (status: RichStepStatus) => status === "done"
          ? <Check size={iconSize.xs} strokeWidth={iconStroke.medium} color={colors.textSecondary} accessible={false} />
          : status === "failed" ? <X size={iconSize.xs} strokeWidth={iconStroke.medium} color={colors.statusError} accessible={false} />
          : status === "current" ? <View style={styles.stepDot} /> : null;
        if (richString(node, "direction") === "row")
          return (
            <View style={styles.steps}>
              {label ? <Text style={[styles.text, styles.medium]}>{label}</Text> : null}
              <View style={styles.stepsRow}>
                {steps.map((step, index) => (
                  <View key={index} style={styles.stepColumn}
                    accessible accessibilityLabel={`${step.label}, ${t(`message.richAnswer.step.${step.status}`)}${step.detail ? `, ${step.detail}` : ""}`}>
                    <View style={styles.stepColumnRail}>
                      <View style={[styles.stepRowLine, index === 0 && styles.transparent]} />
                      <View style={[styles.stepMark, step.status === "done" && styles.stepDone,
                        step.status === "current" && styles.stepCurrent, step.status === "failed" && styles.stepFailed]}>
                        {mark(step.status)}
                      </View>
                      <View style={[styles.stepRowLine, index === steps.length - 1 && styles.transparent]} />
                    </View>
                    <Text numberOfLines={2} style={[styles.caption, styles.stepColumnLabel,
                      step.status !== "pending" && { color: colors.textPrimary }]}>{step.label}</Text>
                  </View>
                ))}
              </View>
            </View>
          );
        return (
          <View style={styles.steps}>
            {label ? <Text style={[styles.text, styles.medium]}>{label}</Text> : null}
            {steps.map((step, index) => (
              <View key={index} style={styles.stepRow}
                accessible accessibilityLabel={`${step.label}, ${t(`message.richAnswer.step.${step.status}`)}${step.detail ? `, ${step.detail}` : ""}`}>
                <View style={styles.stepRail}>
                  <View style={[styles.stepMark, step.status === "done" && styles.stepDone,
                    step.status === "current" && styles.stepCurrent, step.status === "failed" && styles.stepFailed]}>
                    {mark(step.status)}
                  </View>
                  {index < steps.length - 1 ? <View style={styles.stepLine} /> : null}
                </View>
                <View style={styles.stepBody}>
                  <Text style={[styles.text, styles.medium, step.status === "pending" && { color: colors.textSecondary }]}>{step.label}</Text>
                  {step.detail ? <Text style={styles.caption}>{step.detail}</Text> : null}
                </View>
              </View>
            ))}
          </View>
        );
      }
      case "table": {
        // Phones read tables row by row: each row is a labelled block, never a sideways scroll.
        const columns = richTableColumns(node);
        const rows = richTableRows(node, values);
        const editable = typeof node.props.bind === "string";
        const computed = new Set(columns.filter((column) => column.value !== undefined).map((column) => column.key));
        const raw = () => rows.map((row) => Object.fromEntries(Object.entries(row as Record<string, RichData>).filter(([key]) => !computed.has(key))));
        const setCell = (index: number, key: string, v: RichData) =>
          change(bind, raw().map((row, i) => (i === index ? { ...row, [key]: v } : row)));
        return (
          <View style={styles.stack}>
            {label ? <Text style={[styles.text, styles.medium]}>{label}</Text> : null}
            {rows.map((row, index) => (
              <View key={index} style={styles.tableRow}>
                {columns.map((column) => {
                  const cell = cellOf(row, column.key);
                  const input = editable && column.input && !computed.has(column.key);
                  return (
                    <View key={column.key} style={input ? styles.stack : styles.labelRow}>
                      <Text style={styles.caption}>{column.label}</Text>
                      {!input ? (column.link && richSafeUrl(cellOf(row, column.link))
                        ? <Text accessibilityRole="link" style={[styles.text, styles.cellValue, styles.link]}
                            onPress={() => void Linking.openURL(richSafeUrl(cellOf(row, column.link!))!).catch(() => undefined)}>
                            {richDisplay(cell) || richSafeUrl(cellOf(row, column.link))}
                          </Text>
                        : <Text selectable style={[styles.text, styles.cellValue]}>{richDisplay(cell)}</Text>)
                        : column.input === "select" ? (
                          <View style={styles.row}>
                            {column.options.map((option) => (
                              <Fragment key={option.value}>
                                {button(option.label, () => setCell(index, column.key, option.value), cell === option.value)}
                              </Fragment>
                            ))}
                          </View>
                        ) : (
                          <TextInput accessibilityLabel={column.label} value={displayValue(cell)} maxLength={1024}
                            keyboardType={column.input === "number" ? "decimal-pad" : "default"}
                            placeholder={column.input === "date" ? "YYYY-MM-DD" : ""}
                            placeholderTextColor={colors.textPlaceholder}
                            onChangeText={(v) => setCell(index, column.key, column.input === "number" ? richNumberInput(v) : v)}
                            style={styles.input} />
                        )}
                    </View>
                  );
                })}
                {editable ? (
                  <Pressable accessibilityRole="button" accessibilityLabel={t("message.richAnswer.removeRow")} hitSlop={8}
                    onPress={() => change(bind, raw().filter((_, i) => i !== index))} style={styles.removeRow}>
                    <X size={iconSize.action} strokeWidth={iconStroke.thin} color={colors.textSecondary} accessible={false} />
                    <Text style={styles.caption}>{t("message.richAnswer.removeRow")}</Text>
                  </Pressable>
                ) : null}
              </View>
            ))}
            {editable && rows.length < 200 ? (
              <Pressable accessibilityRole="button" onPress={() => change(bind, [...raw(), {}])} style={[styles.button, styles.addRow]}>
                <Plus size={iconSize.action} strokeWidth={iconStroke.thin} color={colors.textPrimary} accessible={false} />
                <Text style={styles.buttonText}>{richString(node, "addLabel") || t("message.richAnswer.addRow")}</Text>
              </Pressable>
            ) : null}
          </View>
        );
      }
      case "chart": {
        const data = richChart(node, values),
          min = Math.min(0, ...data.map((item) => item.value)),
          max = Math.max(0, ...data.map((item) => item.value)),
          span = max - min || 1;
        return (
          <View style={styles.stack}>
            <Text style={styles.text}>{label}</Text>
            {richString(node, "variant") === "line" ? (
              <AnswerLineChart data={data} label={label} node={node} />
            ) : null}
            {richString(node, "variant") !== "line" &&
              data.map((item, index) => (
                <View key={index}>
                  <View style={styles.labelRow}>
                    <Text style={styles.caption}>{item.label}</Text>
                    <Text style={styles.caption}>{item.value}</Text>
                  </View>
                  {richString(node, "variant") !== "line" ? (
                    <View style={styles.track}>
                      <View
                        style={[
                          styles.bar,
                          {
                            backgroundColor:
                              richColor(
                                (node.props.colors as unknown[])?.[index],
                                palette,
                              ) ??
                              richColor(node.props.color, palette) ??
                              colors.textSecondary,
                            marginLeft: `${((Math.min(0, item.value) - min) / span) * 100}%`,
                            width: `${(Math.abs(item.value) / span) * 100}%`,
                          },
                        ]}
                      />
                    </View>
                  ) : null}
                </View>
              ))}
          </View>
        );
      }
      default:
        return null;
    }
  };
  return (
    <View
      testID="message.richAnswer"
      style={styles.stack}
      onLayout={(e) => setRootWidth(e.nativeEvent.layout.width)}
    >
      {doc.roots.map((id) => (
        <Fragment key={id}>{render(id)}</Fragment>
      ))}
      {doc.issues ? (
        <Text style={styles.caption}>{t("message.richAnswer.incomplete")}</Text>
      ) : null}
      {/* Full-screen view of a part marked `expand`: a sheet with its own close control. */}
      {expanded ? <Modal visible animationType="slide" presentationStyle="pageSheet"
        onRequestClose={() => setExpanded(null)}>
        <View style={styles.sheet}>
          <View style={styles.sheetHead}>
            <Text style={[styles.text, styles.medium, styles.sheetTitle]} numberOfLines={1}>
              {richString(doc.nodes.get(expanded.id) ?? { id: "", kind: "stack", props: {}, children: [] }, "label")}
            </Text>
            <Pressable accessibilityRole="button" onPress={() => setExpanded(null)} hitSlop={8} style={styles.sheetClose}>
              <Text style={styles.buttonText}>{t("message.richAnswer.close")}</Text>
            </Pressable>
          </View>
          <ScrollView contentContainerStyle={styles.sheetBody}>
            {/* The full-screen copy lays itself out for the sheet's width. */}
            <View onLayout={(e) => setSheetWidth(e.nativeEvent.layout.width)}>
              {renderContent(expanded.id, {}, true, richWithWidth({ ...rootValues, ...expanded.scope }, sheetWidth), expanded.path)}
            </View>
          </ScrollView>
        </View>
      </Modal> : null}
    </View>
  );
}
function AnswerVector({
  node,
  palette,
  style,
}: {
  node: RichNode;
  palette: RichPalette;
  style?: StyleProp<ViewStyle>;
}) {
  const [width, setWidth] = useState(0);
  const vector = richVector(node, palette);
  const dims = vector.viewBox.split(" ").map(Number);
  const box = StyleSheet.flatten(style) ?? {};
  const height = Math.min(
    typeof box.maxHeight === "number" ? box.maxHeight : Infinity,
    Math.max(
      typeof box.minHeight === "number" ? box.minHeight : 0,
      typeof box.height === "number" ? box.height : (width * dims[3]) / dims[2],
    ),
  );
  const types = {
    path: Path,
    rect: Rect,
    circle: Circle,
    ellipse: Ellipse,
    line: Line,
    polyline: Polyline,
    polygon: Polygon,
    text: SvgText,
  };
  return (
    <View style={style} onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
      <Svg
        width="100%"
        height={height}
        viewBox={vector.viewBox}
        // Unpainted shapes take the host text color instead of SVG's default black.
        fill={palette.primary}
        accessibilityLabel={richString(node, "label", richString(node, "alt"))}
      >
        {vector.shapes.map((shape, index) =>
          createElement(
            types[shape.type] as React.ComponentType<any>,
            { ...shape.props, key: index },
            shape.text,
          ),
        )}
      </Svg>
    </View>
  );
}
function AnswerLayout({
  node,
  palette,
  renderChild,
  style,
}: {
  node: RichNode;
  palette: RichPalette;
  renderChild: (id: string) => ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const [width, setWidth] = useState(0);
  const visual = richVisualStyle(node, palette);
  const aside = richString(node, "layout") === "aside";
  const mobile = width <= 600 && !aside;
  const weights = Array.isArray(node.props.weights)
    ? node.props.weights.filter(
        (v): v is number =>
          typeof v === "number" && Number.isFinite(v) && v > 0,
      )
    : aside
      ? [0.7, 1.8]
      : [];
  const columns =
    visual.flexDirection === "column"
      ? 1
      : Math.max(
          1,
          Math.round(
            mobile
              ? richNumber(node, "mobileColumns", 1)
              : weights.length || richNumber(node, "columns", 2),
          ),
        );
  const gap = Number(visual.gap ?? spacing.sm);
  const horizontalPadding =
    Number(visual.paddingLeft ?? visual.padding ?? 0) +
    Number(visual.paddingRight ?? visual.padding ?? 0);
  const usable = Math.max(
    0,
    width -
      horizontalPadding -
      2 * Number(visual.borderWidth ?? 0) -
      gap * (columns - 1),
  );
  return (
    <View
      style={[{ flexDirection: "row", flexWrap: "wrap", gap }, style]}
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
    >
      {node.children.map((id, i) => (
        <View
          key={id}
          style={{
            width:
              // Ratios still apply when the answer keeps several columns on a phone.
              columns > 1 && (mobile ? weights.length === columns : weights.length > 0)
                ? (usable * weights[i % columns]) /
                  weights.reduce((a, b) => a + b, 0)
                : usable / columns,
            minWidth: 0,
          }}
        >
          {renderChild(id)}
        </View>
      ))}
    </View>
  );
}
function AnswerLineChart({
  data,
  label,
  node,
}: {
  data: { label: string; value: number }[];
  label: string;
  node: RichNode;
}) {
  const { colors } = useTheme();
  const color =
    richColor(node.props.color, richPalette(colors)) ?? colors.textPrimary;
  const styles = useThemedStyles(makeStyles);
  const [width, setWidth] = useState(320);
  const plot = richLinePlot(data, width, node.props);
  return (
    <View onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
      <Svg
        width="100%"
        height={plot.height}
        viewBox={`0 0 ${plot.width} ${plot.height}`}
        accessible
        accessibilityLabel={`${label}. ${data.map((item) => `${item.label}: ${item.value}`).join(", ")}`}
      >
        {plot.ticks.map((tick) => (
          <Fragment key={tick.value}>
            {node.props.showGrid !== false && (
              <Line
                x1={plot.left}
                x2={plot.width - plot.right}
                y1={tick.y}
                y2={tick.y}
                stroke={colors.border}
              />
            )}
            <SvgText
              x={plot.left - 6}
              y={tick.y + 4}
              textAnchor="end"
              fontSize={textStyles.footnote.fontSize}
              fill={colors.textSecondary}
            >
              {tick.label}
            </SvgText>
          </Fragment>
        ))}
        <Polyline
          fill="none"
          stroke={color}
          strokeWidth={richNumber(node, "strokeWidth", iconStroke.regular)}
          points={plot.points.map((p) => `${p.x},${p.y}`).join(" ")}
        />
        {plot.labels.map((tick, i) => (
          <SvgText
            key={`label-${i}`}
            x={tick.x}
            y={plot.labelY}
            textAnchor="middle"
            fontSize={textStyles.footnote.fontSize}
            fill={colors.textSecondary}
          >
            {tick.label}
          </SvgText>
        ))}
        {plot.points.map((p, i) => (
          <Fragment key={i}>
            {node.props.showPoints !== false && (
              <Circle
                cx={p.x}
                cy={p.y}
                r={richNumber(node, "pointRadius", 3)}
                fill={color}
              />
            )}
            {plot.showValues ? (
              <SvgText
                x={p.x}
                y={p.y - 10}
                textAnchor="middle"
                fontSize={textStyles.footnote.fontSize}
                fill={colors.textPrimary}
              >
                {p.value}
              </SvgText>
            ) : null}
          </Fragment>
        ))}
      </Svg>
    </View>
  );
}
function AnswerRange({
  node,
  value,
  onChange,
}: {
  node: RichNode;
  value: unknown;
  onChange: (value: number) => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const [width, setWidth] = useState(0);
  const range = richRange(node, value),
    usable = Math.max(1, width - 28);
  const clamp = (n: number) => Math.max(range.min, Math.min(range.max, n));
  const pick = (event: GestureResponderEvent) => {
    const ratio = Math.max(
      0,
      Math.min(1, (event.nativeEvent.locationX - 14) / usable),
    );
    onChange(
      clamp(
        range.min +
          Math.round((ratio * (range.max - range.min)) / range.step) *
            range.step,
      ),
    );
  };
  return (
    <View
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={richString(node, "label")}
      accessibilityValue={{ min: range.min, max: range.max, now: range.value }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(event) =>
        onChange(
          clamp(
            range.value +
              (event.nativeEvent.actionName === "increment"
                ? range.step
                : -range.step),
          ),
        )
      }
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      onStartShouldSetResponder={() => true}
      onMoveShouldSetResponder={() => true}
      onResponderTerminationRequest={() => false}
      onResponderGrant={pick}
      onResponderMove={pick}
      style={styles.range}
    >
      <View pointerEvents="none" style={styles.rangeTrack} />
      <View
        pointerEvents="none"
        style={[
          styles.thumb,
          {
            left:
              ((range.value - range.min) / (range.max - range.min)) * usable,
          },
        ]}
      />
    </View>
  );
}
const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    iconRow: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: spacing.md,
    },
    iconBody: { flex: 1, gap: spacing.xs, minWidth: 0 },
    iconTitle: {
      ...textStyles.bodyLarge,
      color: colors.textPrimary,
      fontWeight: fontWeight.medium,
    },
    stack: { gap: spacing.lg, minWidth: 0 },
    content: { minWidth: 0, flexShrink: 1 },
    row: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
    labelRow: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      gap: spacing.md,
    },
    text: {
      ...textStyles.bodyLarge,
      color: colors.textPrimary,
      fontWeight: fontWeight.regular,
      flexShrink: 1,
    },
    heading: {
      ...textStyles.subtitle,
      color: colors.textPrimary,
      fontWeight: fontWeight.medium,
    },
    caption: {
      ...textStyles.footnote,
      color: colors.textSecondary,
      fontWeight: fontWeight.regular,
    },
    stat: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      paddingVertical: spacing.md,
      gap: spacing.xs,
    },
    statValue: {
      ...textStyles.headline,
      color: colors.textPrimary,
      fontWeight: fontWeight.medium,
    },
    divider: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    button: {
      minHeight: 44,
      justifyContent: "center",
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      backgroundColor: colors.surfaceElevated,
      borderRadius: radius.pill,
      alignSelf: "flex-start",
    },
    selected: { borderWidth: 1, borderColor: colors.borderStrong },
    disclosure: { minHeight: 44, flexDirection: "row", alignItems: "center", alignSelf: "flex-start", gap: spacing.xs },
    disclosureOpen: { transform: [{ rotate: "180deg" }] },
    buttonText: {
      ...textStyles.body,
      color: colors.textPrimary,
      fontWeight: fontWeight.medium,
    },
    input: {
      ...textStyles.body,
      color: colors.textPrimary,
      backgroundColor: colors.surfaceElevated,
      borderRadius: radius.pill,
      minHeight: 44,
      paddingHorizontal: spacing.lg,
    },
    hidden: { display: "none" },
    transparent: { opacity: 0 },
    repeat: { gap: spacing.lg },
    link: { textDecorationLine: "underline" },
    linkButton: { flexDirection: "row", alignItems: "center", gap: spacing.xs },
    sendPreview: { alignItems: "flex-start" },
    sendPreviewMeasure: { position: "absolute", left: 0, right: 0, opacity: 0 },
    sendPreviewToggle: { minHeight: 44, justifyContent: "center" },
    sendPreviewToggleText: { ...textStyles.footnote, color: colors.textPrimary, fontWeight: fontWeight.medium },
    expandButton: { flexDirection: "row", alignItems: "center", gap: spacing.xs, alignSelf: "flex-end", minHeight: 44 },
    sheet: { flex: 1, backgroundColor: colors.surface },
    sheetHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: spacing.md,
      paddingHorizontal: spacing.lg, paddingVertical: spacing.md, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
    sheetTitle: { flex: 1 },
    sheetClose: { minHeight: 44, justifyContent: "center" },
    sheetBody: { padding: spacing.lg, gap: spacing.md },
    stepsRow: { flexDirection: "row", alignItems: "flex-start" },
    stepColumn: { flex: 1, minWidth: 0, alignItems: "center", gap: spacing.xs },
    stepColumnRail: { flexDirection: "row", alignItems: "center", alignSelf: "stretch" },
    stepRowLine: { flex: 1, height: StyleSheet.hairlineWidth, backgroundColor: colors.border },
    stepColumnLabel: { textAlign: "center" },
    disabled: { opacity: 0.6 },
    medium: { fontWeight: fontWeight.medium },
    textarea: { borderRadius: radius.control, minHeight: 88, paddingVertical: spacing.sm, textAlignVertical: "top" },
    badgeLine: { flexDirection: "row" },
    badge: {
      backgroundColor: colors.surfaceElevated,
      borderRadius: radius.pill,
      paddingHorizontal: spacing.sm,
      paddingVertical: 2,
    },
    badgeText: { ...textStyles.footnote, color: colors.textSecondary, fontWeight: fontWeight.medium },
    steps: { gap: spacing.sm },
    stepRow: { flexDirection: "row", gap: spacing.md },
    stepRail: { alignItems: "center", width: 20 },
    stepMark: {
      width: 20,
      height: 20,
      borderRadius: radius.pill,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: "center",
      justifyContent: "center",
      marginTop: 2,
    },
    stepDone: { borderColor: colors.textSecondary },
    stepCurrent: { borderColor: colors.textPrimary },
    stepFailed: { borderColor: colors.statusError },
    stepDot: { width: 8, height: 8, borderRadius: radius.pill, backgroundColor: colors.textPrimary },
    stepLine: { flex: 1, width: StyleSheet.hairlineWidth, backgroundColor: colors.border, marginTop: spacing.xs },
    stepBody: { flex: 1, minWidth: 0, gap: 2, paddingBottom: spacing.sm },
    tableRow: {
      gap: spacing.sm,
      paddingVertical: spacing.md,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.border,
    },
    cellValue: { textAlign: "right", fontVariant: ["tabular-nums"] },
    removeRow: { flexDirection: "row", alignItems: "center", gap: spacing.xs, alignSelf: "flex-end", minHeight: 44 },
    addRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
    track: {
      height: 8,
      backgroundColor: colors.surfaceElevated,
      borderRadius: radius.micro,
      overflow: "hidden",
    },
    bar: { height: "100%", backgroundColor: colors.textSecondary },
    range: { height: 44, justifyContent: "center" },
    rangeTrack: {
      height: 4,
      marginHorizontal: 14,
      backgroundColor: colors.borderStrong,
      borderRadius: radius.pill,
    },
    thumb: {
      position: "absolute",
      height: 28,
      width: 28,
      borderRadius: radius.pill,
      backgroundColor: colors.textPrimary,
    },
  });
