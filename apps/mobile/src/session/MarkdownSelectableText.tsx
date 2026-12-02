import { useWindowFontScale } from '@/platform/windowDimension';
import { useContext, useRef, type ComponentProps } from 'react';
import { Platform, StyleSheet, type GestureResponderEvent, type StyleProp, type TextStyle } from 'react-native';
import { UITextView } from 'react-native-uitextview';
import { MAX_FONT_SIZE_MULTIPLIER, Text } from '@/components/AppText';
import { i18n } from '@/i18n';
import { SelectionMenuText } from './SelectionMenuText';
import { useCancelShareSelectionRowTap } from './ShareMessageCheckbox';
import { selectableTextVerticalOffset } from './selectableTextAlignment';
import { SelectionQuoteContext, handleSelectionQuoteMenuAction, selectionQuoteMenuLabel } from './selectionQuote';

/**
 * Shared message selection: iOS uses UITextView for native range handles (RN
 * Text only copies whole blocks); Android retains its native selectable Text.
 * Leave selection highlighting to the platform (#1427).
 */
type MarkdownSelectableTextProps = Omit<ComponentProps<typeof Text>, 'selectionColor'> & {
  /**
   * iOS 是否使用可部分选中的 UITextView。普通任务的超长展开正文回退 RN Text:
   * UITextView 在折叠→展开时骤增为超高复用视图会偶发只留下巨高空白容器。
   */
  allowIosUITextView?: boolean;
  /** Decorated table cells must stay on the row grid, including their borders. */
  adjustVerticalAlignment?: boolean;
  /** Include larger inline headings when aligning a combined text run. */
  alignmentTextStyles?: readonly StyleProp<TextStyle>[];
  /** Native paragraph layout is also needed while text is not yet selectable. */
  paragraphLayout?: boolean;
};

export function MarkdownSelectableText({
  allowIosUITextView = true,
  adjustVerticalAlignment = true,
  alignmentTextStyles,
  paragraphLayout = false,
  selectable,
  ...rest
}: MarkdownSelectableTextProps) {
  // chat-text-quote:宿主(MessageRenderer)启用采集时,给 iOS UITextView 传
  // menuActionLabel(系统选择菜单里插入「添加到对话」项,iOS 16+)并挂
  // onTextLayout(缓存逐行渲染文本)+ onMenuAction(菜单点按时按选区偏移切
  // 文本提交)。context 为 null(宿主未启用 / 非会话场景)时零开销走原路径。
  const quoteCtx = useContext(SelectionQuoteContext);
  const renderedLinesRef = useRef<readonly string[]>([]);
  const fontScale = useWindowFontScale();
  if ((selectable || paragraphLayout) && allowIosUITextView && Platform.OS === 'ios') {
    const typography = [rest.style, ...(alignmentTextStyles ?? [])]
      .map((style) => StyleSheet.flatten(style) ?? {});
    const top = selectableTextVerticalOffset(typography, rest.allowFontScaling === false ? 1 : fontScale);
    // Position only the selectable root. RN Text already centers its leading;
    // shifting the bubble itself would also shift pending/Android text and chips.
    const alignedStyle: StyleProp<TextStyle> = adjustVerticalAlignment ? [rest.style, { top }] : rest.style;
    if (!quoteCtx) {
      return (
        <UITextView
          maxFontSizeMultiplier={MAX_FONT_SIZE_MULTIPLIER}
          selectable={selectable === true}
          uiTextView
          {...rest}
          style={alignedStyle}
        />
      );
    }
    return (
      <UITextView
        maxFontSizeMultiplier={MAX_FONT_SIZE_MULTIPLIER}
        selectable={selectable === true}
        uiTextView
        {...rest}
        style={alignedStyle}
        onTextLayout={(e) => {
          // Paragraph layout keeps this UIKit root mounted during streaming.
          // Cache then too: enabling selection alone does not emit a new layout.
          // uitextview 自定义 spec 的 lines 是 string[](RN 核心 Text 是对象数组),
          // 双形态防御:确保缓存的是纯字符串行。
          const rawLines = e.nativeEvent.lines as unknown as readonly (string | { text: string })[];
          renderedLinesRef.current = rawLines.map((line) => (typeof line === 'string' ? line : line.text));
          rest.onTextLayout?.(e);
        }}
        // menuActionLabel / onMenuAction 是 uitextview patch 的扩展 prop,不在
        // RN Text props 里,组件内部私有附加(经 {...rest} 透传到原生组件)。
        {...(selectable ? {
          menuActionLabel: selectionQuoteMenuLabel(),
          sideChatMenuActionLabel: quoteCtx.askInSideChat ? i18n.t('session.sideChat.title') : '',
          onMenuAction: (event: { nativeEvent: { target: number; start: number; end: number } }) => {
            handleSelectionQuoteMenuAction(event, renderedLinesRef.current, quoteCtx);
          },
          onSideChatMenuAction: (event: { nativeEvent: { target: number; start: number; end: number } }) => {
            handleSelectionQuoteMenuAction(event, renderedLinesRef.current, quoteCtx, 'side-chat');
          },
        } : {})}
      />
    );
  }
  return <SelectionMenuText selectable={selectable} {...rest} />;
}

/**
 * iOS UIKit 文本树的嵌套 span 必须也是 UITextView(经库内祖先上下文渲染为原生 child)。
 * 可选正文及需要段落排版的流式正文共用此家族，不能与 RN Text 根混用。
 */
export function MarkdownSelectableSpan(props: ComponentProps<typeof Text> & {
  referenceChipMaxWidth?: number;
  referenceChipBorderColor?: string;
  paragraphIndent?: number;
  paragraphFirstLineIndent?: number;
}) {
  const cancelShareSelectionRowTap = useCancelShareSelectionRowTap();
  const handlePress = props.onPress
    ? (event: GestureResponderEvent) => {
      cancelShareSelectionRowTap?.();
      props.onPress?.(event);
    }
    : undefined;
  return (
    <UITextView
      maxFontSizeMultiplier={MAX_FONT_SIZE_MULTIPLIER}
      {...props}
      onPress={handlePress}
    />
  );
}
