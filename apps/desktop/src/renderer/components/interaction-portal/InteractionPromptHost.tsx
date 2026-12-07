import { useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { getSlotElement, subscribeSlot } from './store';
import { isPluginUiElementVisible, usePluginUiRegions } from '@/cindy-brain/pluginUiVisibility';

export interface InteractionPromptHostProps {
  hasInteraction: boolean;
  children: ReactNode;
  placeholder?: ReactNode;
}

export function InteractionPromptHost({
  hasInteraction,
  children,
  placeholder,
}: InteractionPromptHostProps) {
  const slot = useSyncExternalStore(subscribeSlot, getSlotElement, getSlotElement);
  usePluginUiRegions();

  if (!hasInteraction || !slot || !isPluginUiElementVisible(slot)) {
    return <>{children}</>;
  }

  return (
    <>
      {createPortal(children, slot)}
      {placeholder ?? null}
    </>
  );
}
