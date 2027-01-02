import { useWindowFontScale, useWindowWidth } from '@/platform/windowDimension';
import type { ViewInstance } from 'react-native';
import { botGroupBodyParts } from '@cindy/maker-shared/botGroupPresentation';
import { parseBotGroupAttachmentLinkHref, parseBotGroupSelectionQuotes, type BotGroupAuthorKind, type BotGroupSelectionQuote } from '@cindy/maker-shared/botGroupChat';
import { memo, useContext, useId, useCallback, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { Alert, Linking, Pressable, Platform, StyleSheet, View, type GestureResponderEvent, type LayoutChangeEvent, type StyleProp, type TextStyle } from 'react-native';
import { useTranslation } from 'react-i18next';
import { tokenizeInlineMath } from '@cindy/maker-shared/math-markdown';
import { groupExternalLinkDisplay, groupExternalLinkText } from './groupExternalLinkDisplay';
import { GroupExternalLinkSpan } from './GroupExternalLinkSpan';
import { playHaptic } from '@/platform/haptics';
import { showActionMenu } from '@/platform/chrome/showActionMenu';
import { copyMessageText } from './messageActions';
import { BotGroupLinkLongPressContext, useSuppressMessageLongPress } from './botGroupMessageGestureContext';
import { HighlightedCodeText } from './HighlightedCodeText';
import { MarkdownBlockCopyButton } from './MarkdownBlockCopyButton';
import { MermaidDiagramWebView } from './mermaidWebView';
import { MathFormulaWebView } from './mathWebView';
import { HorizontalSwipeClaimContext, HorizontalSwipeScrollBlock } from './horizontalSwipeClaim';
import { SvgFenceBlock } from './SvgFenceBlock';
import { hasRichAnswer } from '@cindy/maker-shared/rich-answer';
import { botGroupMentionTone, hasBotGroupMentionMarker, type BotGroupTextSegment } from '@cindy/maker-shared/botGroupMentions';
import { MAX_FONT_SIZE_MULTIPLIER, Text } from '@/components/AppText';
import { MarkdownSelectableText, MarkdownSelectableSpan } from './MarkdownSelectableText';
import { fontWeight, monoFont, useTheme, type ThemeColors } from '@/theme';
import { useWallpaper, wallpaperTableSurface } from '@/theme/wallpaper';
import { lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { createReadingStyles } from '@/theme/useReadingStyles';
import { mobileMarkdownListMarkerText, mobileMarkdownTableToTsv, parseMobileMarkdown, parseMobileMarkdownDocument, type MobileMarkdownBlock, type MobileMarkdownInline } from './messageMarkdown';
import { buildMessageContentLayout } from './messageContentLayout';
import { buildMobileMarkdownTableColumnWidths } from './messageTableLayout';
import { botGroupMentionMember, splitMobileBotGroupMentionSegments, type BotGroupMentionContext, type BotGroupMentionPoint } from './botGroupMentions';
import { MarkdownBody, MessagePayloadModal, MessageHeavyContentVisibilityContext } from './MessageRenderer';
import { lightboxImagesForPayload, isLightboxMediaKind } from './messageGallery';
import { ImageLightbox } from './ImageLightbox';
import type { MessagePayload } from './messagePayload';
import { ChatFilePathContext } from './chatFilePathContext';
import { SessionQuickSendProvider, useSessionQuickSend } from './SessionQuickSendContext';
import { MessageListVisibilityContext, useMessageListItemVisible } from './messageListVisibility';
import { SidebarTextRun } from './SidebarTextRun';
import { useSidebarTextRuns } from './useSidebarReadingPosition';
import { presentNativeActionMenu } from './nativeModalPresentation';

type Styles = ReturnType<typeof makeStyles>;
type BodyOptions = {
  richContent?: boolean;
  active?: boolean;
  interactive?: boolean;
  selectable?: boolean;
  inlineAttachmentIds?: ReadonlySet<string>;
  onOpenInlineAttachment?: (attachmentId: string) => void;
  onOpenDiagram?: (source: string) => void;
  onChildLongPress?: () => void;
  onLinkLongPress?: (url: string) => void;
  measureRun?: ReturnType<typeof useSidebarTextRuns>;
};


function useMentionTouchContext(context?: BotGroupMentionContext) {
  const touch = useRef<BotGroupMentionPoint | undefined>(undefined);
  const body = useRef<ViewInstance>(null);
  const onTouchStart = useCallback((event: GestureResponderEvent) => {
      const { pageX, pageY } = event.nativeEvent;
      touch.current = Number.isFinite(pageX) && Number.isFinite(pageY) ? { x: pageX, y: pageY } : undefined;
  }, []);
  const onPress = context?.onPress;
  const anchoredPress = useCallback<BotGroupMentionContext['onPress']>((member, anchor) => {
      const point = touch.current ?? anchor;
      touch.current = undefined;
      if (point) onPress?.(member, point);
      else {
        const target = body.current;
        target?.measureInWindow((x, y, width, height) => {
          if (body.current === target && width > 0 && height > 0) {
            onPress?.(member, { x: x + width / 2, y: y + height / 2 });
          }
        });
      }
  }, [onPress]);
  const { members, mentions, serverBacked, allLabels, allBotsLabels, labels, selfMemberId, emphasize } = context ?? {};
  const anchored = useMemo(() => members && mentions && allLabels && allBotsLabels && labels
    ? { members, mentions, serverBacked: !!serverBacked, allLabels, allBotsLabels, labels, selfMemberId, emphasize, onPress: anchoredPress }
    : undefined, [members, mentions, serverBacked, allLabels, allBotsLabels, labels, selfMemberId, emphasize, anchoredPress]);
  return { ref: body, onTouchStart, context: anchored };
}

function InlineMentionBadge({ label, tone, styles, baseStyle, mentionStyle, textStyle, interactive, onPress, onLongPress }: {
  label: string;
  tone: 'self' | 'all';
  styles: Styles;
  baseStyle?: StyleProp<TextStyle>;
  mentionStyle: TextStyle;
  textStyle?: StyleProp<TextStyle>;
  interactive: boolean;
  onPress?: (event: GestureResponderEvent) => void;
  onLongPress?: (event: GestureResponderEvent) => void;
}) {
  const fontScale = Math.min(useWindowFontScale(), MAX_FONT_SIZE_MULTIPLIER);
  const resolvedFontSize = StyleSheet.flatten([styles.text, baseStyle])?.fontSize ?? styles.text.fontSize;
  const badgeLineHeight = Math.ceil(resolvedFontSize * 1.18);
  const badgeOffset = Math.round(resolvedFontSize * fontScale * 0.18);
  const badgeStyle = [
    styles.mentionBadge,
    tone === 'self' ? styles.mentionSelfBadge : styles.mentionAllBadge,
    { transform: [{ translateY: badgeOffset }] },
  ];
  const content = (
    <Text
      numberOfLines={1}
      style={[styles.text, baseStyle, mentionStyle, textStyle, styles.mentionBadgeText, { lineHeight: badgeLineHeight }]}
    >
      {label}
    </Text>
  );
  if (interactive) {
    return (
      <Pressable
        accessibilityRole="link"
        onPress={onPress}
        onLongPress={onLongPress}
        style={badgeStyle}
      >
        {content}
      </Pressable>
    );
  }
  return (
    <View pointerEvents="none" style={badgeStyle}>
      {content}
    </View>
  );
}

function renderMentionSegments(segments: readonly (BotGroupTextSegment & { label?: string })[], styles: Styles, context?: BotGroupMentionContext, textStyle?: StyleProp<TextStyle>, selectable = true, onChildLongPress?: () => void, baseStyle?: StyleProp<TextStyle>): ReactNode {
  const Span = selectable && Platform.OS === 'ios' ? MarkdownSelectableSpan : Text;
  return segments.map((segment, index) => {
    const label = segment.label ?? segment.text;
    const member = segment.mention && context ? botGroupMentionMember(label, context) : undefined;
    const tone = segment.mention && context && context.emphasize !== false
      ? botGroupMentionTone(label, context.mentions, context.allLabels, context.allBotsLabels, member?.botId, context.selfMemberId)
      : 'plain';
    const isComplete = segment.text === label;
    const mentionStyle = tone === 'self' ? (isComplete ? styles.mentionSelf : styles.mention)
      : tone === 'all' ? (isComplete ? styles.mentionAll : styles.mention)
        : styles.mention;
    const handlePress = member ? (event: GestureResponderEvent) => { event.stopPropagation(); context?.onPress(member); } : undefined;
    const handleLongPress = member ? (event: GestureResponderEvent) => {
      event.stopPropagation();
      onChildLongPress?.();
      playHaptic('selection');
      context?.onPress(member);
    } : undefined;
    if (!selectable && isComplete && (tone === 'self' || tone === 'all')) {
      return (
        <InlineMentionBadge
          key={index}
          label={segment.text}
          tone={tone}
          styles={styles}
          baseStyle={baseStyle}
          mentionStyle={mentionStyle}
          textStyle={textStyle}
          interactive={!!member}
          onPress={handlePress}
          onLongPress={handleLongPress}
        />
      );
    }
    return <Span key={index} style={[segment.mention && mentionStyle, textStyle]}
      accessibilityRole={member ? 'link' : undefined}
      onPress={handlePress}
      onLongPress={handleLongPress}>{segment.text}</Span>;
  });
}

function inlineMathSubFontSize(baseFontSize: number): number {
  if (baseFontSize <= typeScale.bodySmall) return typeScale.micro;
  if (baseFontSize <= typeScale.subtitle) return typeScale.caption;
  return typeScale.footnote;
}

function renderInlines(inlines: readonly MobileMarkdownInline[], styles: Styles, options: BodyOptions, context?: BotGroupMentionContext, baseFontSize: number = typeScale.bodyLarge, baseStyle?: StyleProp<TextStyle>): ReactNode[] {
  const selectable = options.selectable !== false;
  const Span = selectable && Platform.OS === 'ios' ? MarkdownSelectableSpan : Text;
  const markStyles = { strong: styles.strong, emphasis: styles.emphasis, strikethrough: styles.strike };
  let offset = 0;
  const runs = inlines.map(inline => {
    const mathSegments = inline.type === 'math' && options.richContent ? tokenizeInlineMath(inline.text) : null;
    const linkDisplay = inline.type === 'link' && options.richContent ? groupExternalLinkDisplay(inline) : null;
    const text = inline.type === 'image' ? inline.alt ? `[${inline.alt}]` : ''
      : mathSegments ? mathSegments.map(segment => segment.text).join('') : linkDisplay?.text ?? inline.text;
    const start = offset;
    offset += text.length;
    return { inline, mathSegments, linkDisplay, text, start, end: offset, excluded: ['code', 'link', 'image', 'math'].includes(inline.type) };
  });
  offset = 0;
  const visibleText = runs.map(run => run.text).join('');
  const segments = context && hasBotGroupMentionMarker(visibleText) ? splitMobileBotGroupMentionSegments(visibleText, context.labels, context).map(segment => {
    const start = offset;
    offset += segment.text.length;
    return { ...segment, start, end: offset, label: segment.text,
      mention: segment.mention && !runs.some(run => run.excluded && run.start < offset && run.end > start) };
  }) : null;
  return runs.map(({ inline, mathSegments, linkDisplay, text, start, end, excluded }, index) => {
    const textStyle = [...(inline.marks?.map(mark => markStyles[mark]) ?? []),
      inline.type === 'strong' ? styles.strong : inline.type === 'emphasis' ? styles.emphasis
        : inline.type === 'strikethrough' ? styles.strike : inline.type === 'code' ? styles.inlineCode : undefined];
    if (mathSegments) {
      const subFontSize = inlineMathSubFontSize(baseFontSize) * (styles.text.fontSize / typeScale.bodyLarge);
      return (
        <Span key={index} style={textStyle}>
          {mathSegments.map((segment, segIndex) => (
            <Span
              key={`${index}:${segIndex}`}
              style={[
                ...textStyle,
                segment.kind === 'var'
                  ? styles.mathVar
                  : segment.kind === 'sup'
                    ? styles.mathSup
                    : segment.kind === 'sub'
                      ? [segment.italic ? styles.mathVar : styles.mathText, { fontSize: subFontSize }]
                      : styles.mathText,
              ]}
            >
              {segment.text}
            </Span>
          ))}
        </Span>
      );
    }
    if (inline.type === 'link') {
      const attachmentId = parseBotGroupAttachmentLinkHref(inline.url);
      if (attachmentId) {
        const canOpenAttachment = options.richContent
          && options.interactive !== false
          && Boolean(options.onOpenInlineAttachment)
          && Boolean(options.inlineAttachmentIds?.has(attachmentId));
        return (
          <Span
            key={index}
            style={[textStyle, canOpenAttachment && styles.link]}
            accessibilityRole={canOpenAttachment ? 'button' : undefined}
            onPress={canOpenAttachment
              ? (event) => {
                  event.stopPropagation();
                  options.onOpenInlineAttachment?.(attachmentId);
                }
              : undefined}
          >
            {text}
          </Span>
        );
      }
      const clickable = options.richContent && options.interactive !== false && /^https?:\/\//i.test(inline.url);
      const linkStyle = [textStyle, clickable && styles.link, linkDisplay?.github && styles.githubChip];
      if (!clickable) return <Span key={index} style={linkStyle}>{text}</Span>;
      return <GroupExternalLinkSpan key={index} url={inline.url} SpanText={Span} style={linkStyle} stopPropagation
        onLongPress={event => {
          event.stopPropagation();
          options.onChildLongPress?.();
          playHaptic('selection');
          options.onLinkLongPress?.(inline.url);
        }}>{text}</GroupExternalLinkSpan>;
    }
    return <Span key={index} style={textStyle}>{excluded || !segments ? text : renderMentionSegments(segments.flatMap(segment => {
      const from = Math.max(start, segment.start);
      const to = Math.min(end, segment.end);
      return from < to ? [{ text: segment.text.slice(from - segment.start, to - segment.start), mention: segment.mention, label: segment.label }] : [];
    }), styles, context, textStyle, selectable, options.onChildLongPress, baseStyle)}</Span>;
  });
}

function BotGroupMarkdownTable({ block, styles, options, context }: {
  block: Extract<MobileMarkdownBlock, { type: 'table' }>;
  styles: Styles;
  options: BodyOptions;
  context?: BotGroupMentionContext;
}) {
  const screenWidth = useWindowWidth();
  const { colors, mode } = useTheme();
  const { selected: wallpaper, appearance: paperAppearance } = useWallpaper();
  const tableSurface = useMemo(
    () => wallpaperTableSurface(wallpaper, colors, mode, paperAppearance),
    [wallpaper, colors, mode, paperAppearance],
  );
  const claimsHorizontalSwipe = useContext(HorizontalSwipeClaimContext) !== null;
  const [availableWidth, setAvailableWidth] = useState(0);
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const width = event.nativeEvent.layout.width;
    setAvailableWidth(claimsHorizontalSwipe ? Math.max(0, width - StyleSheet.hairlineWidth * 2) : width);
  }, [claimsHorizontalSwipe]);
  const measured = useMemo(() => {
    const measureCells = (cells: readonly MobileMarkdownInline[][]) => cells.map(cell => cell.map(
      (inline): MobileMarkdownInline => inline.type === 'image'
        ? { type: 'text', text: inline.alt ? `[${inline.alt}]` : '' }
        : inline,
    ));
    return { header: measureCells(block.header), rows: block.rows.map(row => ({ ...row, cells: measureCells(row.cells) })) };
  }, [block]);
  const minWidth = buildMessageContentLayout({ screenWidth }).markdownTableCellMinWidth;
  const linkText = options.richContent ? groupExternalLinkText : undefined;
  const widths = useMemo(() => buildMobileMarkdownTableColumnWidths({ ...measured, availableWidth, minWidth, linkText }),
    [measured, availableWidth, minWidth, linkText]);
  const tableSelectable = options.selectable !== false;
  const renderRow = (cells: readonly MobileMarkdownInline[][], key: string, header = false) => (
    <View key={key} style={[styles.tableRow, header && styles.tableHeaderRow, header && tableSurface && { backgroundColor: tableSurface.headerFill }]}>
      {widths.map((width, index) => (
        <View key={index} style={[styles.tableCell, { width }]}>
          <MarkdownSelectableText selectable={tableSelectable} allowIosUITextView={tableSelectable} style={[styles.tableText, header && styles.tableHeaderText]}>
            {renderInlines(cells[index] ?? [], styles, options, context, typeScale.bodySmall, [styles.tableText, header && styles.tableHeaderText])}
          </MarkdownSelectableText>
        </View>
      ))}
    </View>
  );
  return <HorizontalSwipeScrollBlock style={styles.tableScroll} scrollStyle={styles.tableScroll} onScrollLayout={onLayout}
    footer={options.richContent && options.interactive !== false ? (
      <MarkdownBlockCopyButton kind="table" text={mobileMarkdownTableToTsv(block)} />
    ) : null}>
    <View style={[styles.table, tableSurface && { backgroundColor: tableSurface.bodyFill }]}>
      {renderRow(block.header, `${block.key}:header`, true)}
      {block.rows.map(row => renderRow(row.cells, row.key))}
    </View>
  </HorizontalSwipeScrollBlock>;
}

function renderCodeBlock(
  block: { key?: string; language?: string; text: string },
  styles: Styles,
  options: Pick<BodyOptions, 'richContent' | 'interactive' | 'selectable'>,
): ReactNode {
  const selectable = options.selectable !== false;
  if (options.richContent) {
    const copyable = options.interactive !== false && block.text.trim().length > 0;
    return <View key={block.key} style={[styles.codeBlock, copyable && styles.codeWithCopy]}>
      <HighlightedCodeText text={block.text} language={block.language} styles={styles} selectable={selectable} allowIosUITextView={selectable}
        SpanComponent={selectable && Platform.OS === 'ios' ? MarkdownSelectableSpan : Text} />
      {copyable ? <MarkdownBlockCopyButton text={block.text} /> : null}
    </View>;
  }
  return renderSourceBlock({ key: block.key ?? '', text: block.text }, styles, selectable);
}

function renderBlock(
  block: MobileMarkdownBlock,
  styles: Styles,
  options: BodyOptions,
  diagramLabel: string,
  context?: BotGroupMentionContext,
  renderSvgSource?: (text: string) => ReactNode,
): ReactNode {
  const selectable = options.selectable !== false;
  const { measureRun } = options;
  const textRun = <Block extends Extract<MobileMarkdownBlock, { inlines: unknown }>>(source: Block, style: StyleProp<TextStyle>, inlines: (source: Block) => ReactNode) => {
    const text = (run: Block, props?: Pick<ComponentProps<typeof MarkdownSelectableText>, 'onLayout' | 'style'>) =>
      <MarkdownSelectableText key={run.key} onLayout={props?.onLayout} selectable={selectable} allowIosUITextView={selectable}
        style={props?.style ? [style, props.style] : style}>{inlines(run)}</MarkdownSelectableText>;
    return measureRun ? <SidebarTextRun key={source.key} id={source.key} blocks={[source]} measure={measureRun}>
      {([run], props) => run ? text(run, props) : null}
    </SidebarTextRun> : text(source);
  };
  switch (block.type) {
    case 'heading':
      return textRun(block, [styles.text, styles.heading], run => renderInlines(run.inlines, styles, options, context, typeScale.bodyLarge, styles.heading));
    case 'blockquote':
      return <View key={block.key} style={styles.quote}>
        {textRun(block, [styles.text, styles.quoteText], run => renderInlines(run.inlines, styles, options, context && { ...context, emphasize: false }))}
      </View>;
    case 'list_item':
      return <View key={block.key} style={[styles.listItem, { paddingLeft: (block.depth ?? 0) * styles.text.fontSize }]}>
        <Text style={styles.text}>{mobileMarkdownListMarkerText(block).trim()}</Text>
        {textRun(block, [styles.text, styles.listText], run => renderInlines(run.inlines, styles, options, context))}
      </View>;
    case 'code':
      return renderCodeBlock(block, styles, options);
    case 'mermaid':
      if (options.richContent) return <View key={block.key}>
        <MermaidDiagramWebView active={options.active} source={block.text} cachePreview testID="botGroup.mermaidDiagram" />
        {options.onOpenDiagram && options.interactive !== false ? <Pressable
          accessibilityLabel={diagramLabel} accessibilityRole="button" style={StyleSheet.absoluteFill}
          onPress={event => { event?.stopPropagation?.(); options.onOpenDiagram?.(block.text); }} testID="botGroup.openDiagram" /> : null}
      </View>;
      return renderSourceBlock(block, styles, selectable);
    case 'svg': {
      if (!options.richContent) return renderCodeBlock({ key: block.key, language: 'svg', text: block.text }, styles, options);
      return <SvgFenceBlock key={block.key} text={block.text} interactive={options.interactive !== false}
        renderSource={renderSvgSource ?? (svgText => renderCodeBlock({ language: 'svg', text: svgText }, styles, options))} />;
    }
    case 'math':
      if (options.richContent) return <MathFormulaWebView active={options.active} key={block.key} source={block.text} testID="botGroup.mathFormula" />;
      return renderSourceBlock(block, styles, selectable);
    case 'table':
      return <BotGroupMarkdownTable key={block.key} block={block} styles={styles} options={options} context={context} />;
    case 'carousel':
      return (
        <View key={block.key} style={styles.codeBlock}>
          {block.slides.flatMap((slide, slideIndex) =>
            slide.map((child) => renderBlock({ ...child, key: `${block.key}:${slideIndex}:${child.key}` }, styles, options, diagramLabel, context, renderSvgSource)),
          )}
        </View>
      );
    default:
      return textRun(block, styles.text, run => renderInlines(run.inlines, styles, options, context));
  }
}

function renderSourceBlock(block: { key: string; text: string }, styles: Styles, selectable = true) {
  return <View key={block.key} style={styles.codeBlock}>
    <MarkdownSelectableText selectable={selectable} allowIosUITextView={selectable} style={styles.markdownCodeText}>{block.text}</MarkdownSelectableText>
  </View>;
}

const BotGroupMarkdownBlock = memo(function BotGroupMarkdownBlock({ block, styles, diagramLabel, context, renderSvgSource, ...options }: {
  block: MobileMarkdownBlock; styles: Styles; diagramLabel: string; context?: BotGroupMentionContext;
  renderSvgSource?: (text: string) => ReactNode;
} & BodyOptions) {
  return renderBlock(block, styles, options, diagramLabel, context, renderSvgSource);
});

function parseHumanGroupBody(content: string): MobileMarkdownBlock[] {
  const { blocks, ranges } = parseMobileMarkdownDocument(content);
  const body: MobileMarkdownBlock[] = [];
  for (const [index, block] of blocks.entries()) {
    const previous = body[body.length - 1];
    if (block.type === 'paragraph' && previous?.type === 'paragraph') {
      const lineBreaks = ranges[index].startLine - ranges[index - 1].endLineExclusive + 1;
      previous.inlines.push({ type: 'text', text: '\n'.repeat(lineBreaks) }, ...block.inlines);
    } else {
      body.push(block.type === 'paragraph' ? { ...block, inlines: [...block.inlines] } : block);
    }
  }
  return body;
}

const FOLDED_QUOTE_MAX_LINES = 6;
const FOLDED_QUOTE_MAX_CHARS = 100;

function foldSelectionQuote(text: string): string {
  const folded = [...text.split('\n').slice(0, FOLDED_QUOTE_MAX_LINES).join('\n')].slice(0, FOLDED_QUOTE_MAX_CHARS).join('');
  return folded.length < text.length ? `${folded.trimEnd()}…` : text;
}

function SelectionQuote({ quote, styles, selectable }: { quote: BotGroupSelectionQuote; styles: Styles; selectable: boolean }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const folded = useMemo(() => foldSelectionQuote(quote.text), [quote.text]);
  return <View style={styles.quote}>
    <View accessibilityLabel={`${quote.authorName}: ${quote.text}`} testID="botGroup.message.selectionQuote">
      <MarkdownSelectableText selectable={selectable} allowIosUITextView={selectable} style={[styles.text, styles.quoteText]}>{`${quote.authorName}: ${expanded ? quote.text : folded}`}</MarkdownSelectableText>
    </View>
    {folded === quote.text ? null : <Pressable accessibilityRole="button" accessibilityState={{ expanded }} hitSlop={spacing.md}
      onPress={() => setExpanded(value => !value)} style={styles.quoteToggle} testID="botGroup.message.selectionQuoteToggle">
      <Text style={styles.quoteToggleText}>{t(expanded ? 'groupChat.topicCard.collapse' : 'groupChat.topicCard.expand')}</Text>
    </Pressable>}
  </View>;
}

function SelectionQuotes({ quotes, styles, selectable, followed }: { quotes: readonly BotGroupSelectionQuote[]; styles: Styles; selectable: boolean; followed: boolean }) {
  if (!quotes.length) return null;
  return <View style={[styles.quotes, followed && styles.quotesFollowed]}>
    {quotes.map((quote, index) => <SelectionQuote key={index} quote={quote} styles={styles} selectable={selectable} />)}
  </View>;
}

export function BotGroupMarkdownText({ content: source, authorKind, mentionContext, richContent = false, interactive = true, active = true, selectable = true, inlineAttachmentIds, onOpenInlineAttachment, onOpenDiagram, messageKey, messageId, readOnly = false, onRichSend }: {
  content: string; authorKind?: BotGroupAuthorKind; mentionContext?: BotGroupMentionContext;
  messageKey?: string; messageId?: string; readOnly?: boolean;
  onRichSend?: (text: string) => Promise<boolean>;
} & BodyOptions) {
  const { quotes, body: content } = useMemo(() => authorKind === 'user'
    ? parseBotGroupSelectionQuotes(source) : { quotes: [], body: source }, [authorKind, source]);
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const { mode } = useTheme();
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const styles = useGroupReadingStyles();
  const suppressMessageLongPress = useSuppressMessageLongPress();
  const openLinkActionSheet = useCallback((url: string) => {
    const tr = tRef.current;
    let host = '';
    try { host = new URL(url).host; } catch { }
    const openLabel = host ? tr('plugins.openLinkHost', { host }) : tr('interaction.inputHandoff.deviceCode.open');
    const copyLabel = tr('interaction.inputHandoff.qr.copyLink');
    const cancelLabel = tr('session.common.cancel');
    const previewTitle = url.length > 96 ? `${url.slice(0, 95)}…` : url;
    const runAction = (action: 'open' | 'copy') => {
      if (action === 'open') void Linking.openURL(url).catch(() => undefined);
      else void copyMessageText(url);
    };
    const present = (dismiss: () => void) => {
      if (Platform.OS === 'ios') {
        const uiStyle = modeRef.current === 'dark' || modeRef.current === 'light' ? modeRef.current : undefined;
        void showActionMenu({
          title: previewTitle,
          items: [
            { key: 'open', label: openLabel },
            { key: 'copy', label: copyLabel },
          ],
          cancelLabel,
          ...(uiStyle ? { userInterfaceStyle: uiStyle } : {}),
        }).then((result) => {
          dismiss();
          if (result.kind === 'action') runAction(result.key);
        }, () => {
          dismiss();
        });
        return;
      }
      Alert.alert(previewTitle, undefined, [
        { text: openLabel, onPress: () => { dismiss(); runAction('open'); } },
        { text: copyLabel, onPress: () => { dismiss(); runAction('copy'); } },
        { text: cancelLabel, style: 'cancel', onPress: dismiss },
      ], { onDismiss: dismiss });
    };
    if (Platform.OS === 'ios' || Platform.OS === 'android') presentNativeActionMenu(present);
    else present(() => {});
  }, []);
  const touch = useMentionTouchContext(hasBotGroupMentionMarker(content) ? mentionContext : undefined);
  const width = useWindowWidth();
  const instanceKey = useId();
  const sender = useSessionQuickSend();
  const visibility = useContext(MessageListVisibilityContext);
  const visible = useMessageListItemVisible(messageId ?? instanceKey);
  const [payload, setPayload] = useState<MessagePayload | null>(null);
  const layout = useMemo(() => buildMessageContentLayout({ screenWidth: width }), [width]);
  const rich = authorKind === 'bot' && hasRichAnswer(content);
  const blocks = useMemo(() => rich ? [] : authorKind === 'user' ? parseHumanGroupBody(content) : botGroupBodyParts(content, authorKind).flatMap((part, index): MobileMarkdownBlock[] => part.kind === 'markdown'
    ? parseMobileMarkdown(part.content).map(block => ({ ...block, key: `${index}:${block.key}` }))
    : [{ type: 'paragraph', key: String(index), inlines: [{ type: 'text', text: part.content }] }]), [content, authorKind, rich]);
  const measureRun = useSidebarTextRuns(authorKind !== 'user' && blocks.length ? messageKey : undefined);
  const handleRichLinkLongPress = useCallback((url: string) => {
    suppressMessageLongPress();
    playHaptic('selection');
    openLinkActionSheet(url);
  }, [suppressMessageLongPress, openLinkActionSheet]);
  const renderSvgSource = useCallback(
    (svgText: string) => renderCodeBlock({ language: 'svg', text: svgText }, styles, { richContent, interactive, selectable }),
    [styles, richContent, interactive, selectable],
  );
  if (rich) return (
    <BotGroupLinkLongPressContext.Provider value={interactive ? handleRichLinkLongPress : null}>
      <SessionQuickSendProvider value={readOnly || !interactive ? null : onRichSend && sender ? onRichSend : sender}>
        <MessageHeavyContentVisibilityContext.Provider value={active && !payload && (!visibility || visible)}>
          <ChatFilePathContext.Provider value={null}>
            <MarkdownBody renderRichAnswers publicMediaOnly richStateKey={messageKey ?? instanceKey}
              groupExternalLinks={richContent ? (interactive ? 'interactive' : 'static') : undefined}
              inlineAttachmentIds={inlineAttachmentIds}
              onOpenInlineAttachment={onOpenInlineAttachment}
              codeCopyEnabled={interactive}
              markdownImageCacheKey={messageKey ?? instanceKey} layout={layout} text={content} selectable={selectable} allowIosUITextView={selectable}
              onOpenPayload={next => {
                if (next.kind === 'mermaid' || (next.kind === 'media' && /^https?:\/\//i.test(next.media.url))) setPayload(next);
              }} />
            {payload?.kind === 'media' && isLightboxMediaKind(payload.media.kind)
              ? <ImageLightbox images={lightboxImagesForPayload([], payload)}
                  initialUrl={payload.media.url} onClose={() => setPayload(null)} />
              : payload ? <MessagePayloadModal payload={payload} onClose={() => setPayload(null)} /> : null}
          </ChatFilePathContext.Provider>
        </MessageHeavyContentVisibilityContext.Provider>
      </SessionQuickSendProvider>
    </BotGroupLinkLongPressContext.Provider>
  );
  const diagramLabel = t('message.renderer.openDiagramDetail');
  return <View ref={touch.ref} collapsable={false} style={styles.body} onTouchStart={touch.onTouchStart}><SelectionQuotes quotes={quotes} styles={styles} selectable={selectable} followed={Boolean(content)} />{blocks.map(block =>
    <BotGroupMarkdownBlock key={block.key} block={block} styles={styles} diagramLabel={diagramLabel}
      context={touch.context} richContent={richContent} interactive={interactive} selectable={selectable}
      inlineAttachmentIds={inlineAttachmentIds} onOpenInlineAttachment={onOpenInlineAttachment}
      renderSvgSource={block.type === 'svg' || block.type === 'carousel' ? renderSvgSource : undefined}
      measureRun={measureRun}
      onChildLongPress={suppressMessageLongPress}
      onLinkLongPress={openLinkActionSheet}
      active={block.type === 'mermaid' || block.type === 'math' ? active : undefined}
      onOpenDiagram={block.type === 'mermaid' ? onOpenDiagram : undefined} />)}</View>;
}

export function BotGroupUserText({ content: source, mentionLabels, mentionContext, selectable = true }: { content: string; mentionLabels: readonly string[]; mentionContext?: BotGroupMentionContext; selectable?: boolean }) {
  const { quotes, body: content } = useMemo(() => parseBotGroupSelectionQuotes(source), [source]);
  const styles = useGroupReadingStyles();
  const suppressMessageLongPress = useSuppressMessageLongPress();
  const touch = useMentionTouchContext(hasBotGroupMentionMarker(content) ? mentionContext : undefined);
  const text = useMemo(() => renderMentionSegments(splitMobileBotGroupMentionSegments(content, mentionLabels, touch.context), styles, touch.context, undefined, selectable, suppressMessageLongPress),
    [content, mentionLabels, styles, touch.context, selectable, suppressMessageLongPress]);
  return <View ref={touch.ref} collapsable={false} style={styles.body} onTouchStart={touch.onTouchStart}>
    <SelectionQuotes quotes={quotes} styles={styles} selectable={selectable} followed={Boolean(content)} />
    {content ? <MarkdownSelectableText selectable={selectable} allowIosUITextView={selectable} style={styles.text}>
      {text}
    </MarkdownSelectableText> : null}
  </View>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  body: { gap: spacing.sm, minWidth: 0 },
  text: { color: colors.textPrimary, fontSize: typeScale.bodyLarge, lineHeight: lineHeight.bodyLarge },
  heading: { fontWeight: fontWeight.semibold },
  strong: { fontWeight: fontWeight.semibold },
  emphasis: { fontStyle: 'italic' },
  strike: { textDecorationLine: 'line-through' },
  mathVar: {
    fontFamily: Platform.select({ ios: 'Times New Roman', android: 'serif', default: 'serif' }),
    fontStyle: 'italic',
  },
  mathText: {
    fontFamily: Platform.select({ ios: 'Times New Roman', android: 'serif', default: 'serif' }),
    fontStyle: 'normal',
  },
  mathSup: {
    fontFamily: Platform.select({ ios: 'Helvetica Neue', android: 'sans-serif', default: undefined }),
    fontStyle: 'normal',
  },
  link: { textDecorationLine: 'underline' },
  githubChip: { backgroundColor: colors.surfaceChip },
  inlineCode: { fontFamily: monoFont, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodyLarge, color: colors.chatInlineCodeText },
  quote: { borderLeftWidth: 2, borderLeftColor: colors.border, paddingLeft: spacing.md },
  quoteText: { color: colors.textSecondary },
  quotes: { gap: spacing.lg },
  quotesFollowed: { paddingBottom: spacing.sm },
  quoteToggle: { alignSelf: 'flex-start', paddingTop: spacing.xs },
  quoteToggleText: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
  listItem: { flexDirection: 'row', gap: spacing.sm },
  listText: { flex: 1, minWidth: 0 },
  codeBlock: { backgroundColor: colors.chatCodeSurface, borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.control, paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
  markdownCodeText: { color: colors.textPrimary, fontFamily: monoFont, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, flexShrink: 1, maxWidth: '100%' },
  codeWithCopy: { paddingRight: spacing.sm + spacing.xxl + spacing.md, minHeight: spacing.sm + spacing.xxl + spacing.sm },
  syntaxKeyword: { color: colors.syntaxKeyword },
  syntaxString: { color: colors.syntaxString },
  syntaxComment: { color: colors.syntaxComment },
  syntaxNumber: { color: colors.syntaxNumber },
  syntaxFunction: { color: colors.syntaxFunction },
  syntaxProperty: { color: colors.syntaxProperty },
  tableScroll: { maxWidth: '100%' },
  table: { borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.container, overflow: 'hidden' },
  tableRow: { flexDirection: 'row' },
  tableHeaderRow: { backgroundColor: colors.surfaceElevated },
  tableCell: { flexShrink: 0, borderRightColor: colors.border, borderRightWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border, borderBottomWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.sm, paddingVertical: spacing.xs },
  tableText: { color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall },
  tableHeaderText: { color: colors.textSecondary, fontWeight: fontWeight.medium },
  mention: { color: colors.groupMentionText },
  mentionSelf: { color: colors.groupMentionSelfForeground, backgroundColor: colors.groupMentionSelfBackground, fontWeight: fontWeight.medium },
  mentionAll: { color: colors.groupMentionText, backgroundColor: `${colors.groupMentionText}24`, fontWeight: fontWeight.medium },
  mentionBadge: {
    borderRadius: radius.micro,
    paddingHorizontal: spacing.xs + 1,
    paddingVertical: 1,
    maxWidth: '100%',
    alignSelf: 'flex-start',
    justifyContent: 'center',
  },
  mentionSelfBadge: { backgroundColor: colors.groupMentionSelfBackground },
  mentionAllBadge: { backgroundColor: `${colors.groupMentionText}24` },
  mentionBadgeText: {
    backgroundColor: 'transparent',
    ...(Platform.OS === 'android' ? { includeFontPadding: false } : {}),
  },
});

const useGroupReadingStyles = createReadingStyles(makeStyles, ['text', 'inlineCode', 'markdownCodeText', 'tableText']);
