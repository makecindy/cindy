import type { TextInstance } from 'react-native';
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { findNodeHandle, Platform, type LayoutChangeEvent, type TextProps } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';

import { Text } from '@/components/AppText';
import { i18n } from '@/i18n';
import { useMessageHistoryActive } from './messageHistoryActivity';
import { MessageListItemViewableContext } from './messageListVisibility';
import { commitSelectionMenuAction, SelectionQuoteContext, selectionQuoteMenuLabel } from './selectionQuote';
import { useMarkdownBlockViewport } from './useMarkdownBlockViewport';

interface SelectionMenuActionEvent {
  registration: string;
  action: string;
  text: string;
}

interface SelectionMenuNative {
  attach(tag: number, registration: string, quoteLabel: string, sideChatLabel: string): Promise<void>;
  detach(registration: string): Promise<void>;
  addListener(name: 'onAction', handler: (event: SelectionMenuActionEvent) => void): { remove(): void };
}

const native = Platform.OS === 'android'
  ? requireOptionalNativeModule<SelectionMenuNative>('CindySelectionMenu')
  : null;

let nextRegistration = 0;
const registrationHandlers = new Map<string, (event: SelectionMenuActionEvent) => void>();
let sharedSubscription: { remove(): void } | null = null;

function registerSelectionMenuAction(
  registration: string,
  handler: (event: SelectionMenuActionEvent) => void,
): void {
  registrationHandlers.set(registration, handler);
  if (!sharedSubscription && native) {
    sharedSubscription = native.addListener('onAction', (event) => {
      registrationHandlers.get(event.registration)?.(event);
    });
  }
}

function unregisterSelectionMenuAction(registration: string): void {
  registrationHandlers.delete(registration);
  if (registrationHandlers.size === 0 && sharedSubscription) {
    sharedSubscription.remove();
    sharedSubscription = null;
  }
}

interface AttachedSelectionMenu {
  tag: number;
  registration: string;
  quoteCallback: NonNullable<React.ContextType<typeof SelectionQuoteContext>>['commitQuote'];
  quoteLabel: string;
  sideChatLabel: string;
}

export function SelectionMenuText(props: TextProps) {
  const historyActive = useMessageHistoryActive();
  const selectable = Platform.OS === 'android' && !historyActive ? false : props.selectable;
  const [view, setView] = useState({ key: 0, hadFocus: false });
  if (!selectable && view.hadFocus) {
    setView({ key: view.key + 1, hadFocus: false });
  }
  const rememberFocus = useCallback(() => {
    setView(current => current.hadFocus ? current : { ...current, hadFocus: true });
  }, []);
  const focusProps = Platform.OS === 'android' && selectable ? { onFocusCapture: rememberFocus } : undefined;
  return <SelectionMenuView key={view.key} {...props} {...focusProps} selectable={selectable} />;
}

function SelectionMenuView({ onLayout, ...props }: TextProps) {
  const ctx = useContext(SelectionQuoteContext);
  const itemViewable = useContext(MessageListItemViewableContext);
  const latestContext = useRef(ctx);
  useLayoutEffect(() => { latestContext.current = ctx; }, [ctx]);
  const quoteCallback = ctx?.commitQuote;
  const textRef = useRef<TextInstance>(null);
  const tagRef = useRef<number | null>(null);
  const attachedRef = useRef<AttachedSelectionMenu | null>(null);
  const quoteLabel = selectionQuoteMenuLabel();
  const sideChatLabel = ctx?.askInSideChat ? i18n.t('session.sideChat.title') : '';
  const eligible = Boolean(native && props.selectable && quoteCallback);
  const { visible, onLayout: measureText } = useMarkdownBlockViewport(itemViewable !== false, eligible, textRef);
  const shouldAttach = eligible && (itemViewable !== false || visible);
  const desiredRef = useRef({ shouldAttach, quoteCallback, quoteLabel, sideChatLabel });
  desiredRef.current = { shouldAttach, quoteCallback, quoteLabel, sideChatLabel };

  const detachCurrent = useCallback(() => {
    const previous = attachedRef.current;
    if (!previous) return;
    attachedRef.current = null;
    unregisterSelectionMenuAction(previous.registration);
    void native?.detach(previous.registration).catch(() => {});
  }, []);

  const syncAttachment = useCallback(() => {
    const tag = tagRef.current;
    const {
      shouldAttach: active,
      quoteCallback: commitQuote,
      quoteLabel: nextQuoteLabel,
      sideChatLabel: nextSideChatLabel,
    } = desiredRef.current;
    if (!native || !tag || !active || !commitQuote) {
      detachCurrent();
      return;
    }
    const existing = attachedRef.current;
    if (
      existing
      && existing.tag === tag
      && existing.quoteCallback === commitQuote
      && existing.quoteLabel === nextQuoteLabel
      && existing.sideChatLabel === nextSideChatLabel
    ) {
      return;
    }
    detachCurrent();
    const registration = String(++nextRegistration);
    attachedRef.current = {
      tag,
      registration,
      quoteCallback: commitQuote,
      quoteLabel: nextQuoteLabel,
      sideChatLabel: nextSideChatLabel,
    };
    registerSelectionMenuAction(registration, (event) => {
      const current = latestContext.current;
      if (current?.commitQuote === commitQuote) {
        commitSelectionMenuAction(event.action, event.text, current);
      }
    });
    void native.attach(tag, registration, nextQuoteLabel, nextSideChatLabel).catch(() => {});
  }, [detachCurrent]);

  useEffect(() => {
    syncAttachment();
  }, [shouldAttach, quoteCallback, quoteLabel, sideChatLabel, syncAttachment]);

  useEffect(() => detachCurrent, [detachCurrent]);

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    if (native) {
      const nextTag = findNodeHandle(textRef.current) ?? null;
      if (tagRef.current !== nextTag) {
        tagRef.current = nextTag;
        syncAttachment();
      }
    }
    measureText?.();
    onLayout?.(event);
  }, [measureText, onLayout, syncAttachment]);

  return <Text {...props} ref={textRef} onLayout={native || onLayout ? handleLayout : undefined} />;
}
