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

type MarkdownSelectableTextProps = Omit<ComponentProps<typeof Text>, 'selectionColor'> & {
  allowIosUITextView?: boolean;
  adjustVerticalAlignment?: boolean;
  alignmentTextStyles?: readonly StyleProp<TextStyle>[];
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
  const quoteCtx = useContext(SelectionQuoteContext);
  const renderedLinesRef = useRef<readonly string[]>([]);
  const fontScale = useWindowFontScale();
  if ((selectable || paragraphLayout) && allowIosUITextView && Platform.OS === 'ios') {
    const typography = [rest.style, ...(alignmentTextStyles ?? [])]
      .map((style) => StyleSheet.flatten(style) ?? {});
    const top = selectableTextVerticalOffset(typography, rest.allowFontScaling === false ? 1 : fontScale);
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
          const rawLines = e.nativeEvent.lines as unknown as readonly (string | { text: string })[];
          renderedLinesRef.current = rawLines.map((line) => (typeof line === 'string' ? line : line.text));
          rest.onTextLayout?.(e);
        }}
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
