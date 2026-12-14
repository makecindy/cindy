import { botGroupInputElement, type BotGroupTextInput } from './botGroupTextInput';
import { useEffect, type MouseEvent, type RefObject } from 'react';

export const BOT_GROUP_COMPOSER_DOCK = 'shrink-0 px-[var(--cindy-input-pad,40px)] pb-4 pt-2';

export const BOT_GROUP_COMPOSER_COLUMN = 'relative mx-auto w-full max-w-[var(--cindy-input-width,934px)]';

export const BOT_GROUP_COMPOSER_INPUT =
  'max-h-60 min-h-6 w-full resize-none overflow-y-auto bg-transparent text-15 leading-[1.6] text-[var(--chat-input-text)] outline-none placeholder:text-[var(--chat-input-placeholder)] focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60';

export const BOT_GROUP_COMPOSER_FOOTER = 'flex min-h-7 items-center justify-between gap-3';

export const BOT_GROUP_COMPOSER_FOOTER_START = 'flex min-w-0 items-center gap-2';

export function keepBotGroupComposerInputFocus(ref: RefObject<BotGroupTextInput | null>) {
  return (event: MouseEvent) => {
    if (ref.current && document.activeElement === botGroupInputElement(ref.current)) event.preventDefault();
  };
}

export function fitBotGroupComposerInput(element: HTMLTextAreaElement): void {
  element.style.height = 'auto';
  element.style.height = `${element.scrollHeight}px`;
}

export function useRefitBotGroupComposerInputOnResize(
  ref: RefObject<BotGroupTextInput | null>,
  mounted = true,
): void {
  useEffect(() => {
    const element = botGroupInputElement(ref.current);
    if (!mounted || !(element instanceof HTMLTextAreaElement) || typeof ResizeObserver === 'undefined') return;
    let width = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === width) return;
      width = element.clientWidth;
      fitBotGroupComposerInput(element);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, mounted]);
}
