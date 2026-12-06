import { createContext } from 'react';
import type { RemoteResourceBlock } from '@cindy/device-link';
import { buildPluginResourceCacheKey, peekPluginResourceCache } from './pluginResultCardCache';

export interface RenderedPluginCardImage {
  id: string;
  url: string;
}

interface RenderedCard {
  images: readonly RenderedPluginCardImage[];
  childCallIds: readonly string[];
}

export type RenderedPluginCards = WeakMap<readonly RemoteResourceBlock[], Map<string, RenderedCard>>;
export const PluginCardComparisonViews = createContext<RenderedPluginCards | null>(null);

type CardMessage = { sessionId: string; id: string };

export function pluginCardComparisonViewKey(message: CardMessage, rootCallId: string, callId: string): string {
  return JSON.stringify([message.sessionId, message.id, rootCallId, callId]);
}

export function readRenderedPluginCardImages(
  views: RenderedPluginCards,
  accountGeneration: number,
  deviceId: string,
  message: CardMessage,
  rootCallId: string,
): (RenderedPluginCardImage & { callId: string })[] {
  const read = (callId: string) => {
    const binding = buildPluginResourceCacheKey(accountGeneration, deviceId, message.sessionId, callId, 'plugin-results', 'card', false);
    const card = peekPluginResourceCache(binding);
    if (!card || card.stale || card.superseded || card.error || card.callId !== callId) return;
    return views.get(card.blocks)?.get(pluginCardComparisonViewKey(message, rootCallId, callId));
  };
  const root = read(rootCallId);
  if (!root) return [];
  return [rootCallId, ...root.childCallIds].flatMap((callId) => {
    const rendered = callId === rootCallId ? root : read(callId);
    return rendered?.images.map(image => ({ ...image, callId })) ?? [];
  });
}
