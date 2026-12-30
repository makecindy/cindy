import type { ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import type { RemoteResourceBlock } from '@cindy/device-link';
import { extractPayloadToolResultMedia, managedToolMediaKind } from '@cindy/maker-shared/payload-summary';
import { spacing } from '@/theme';
import { MessageContentOpenButton } from './MessageContentOpenButton';

export type PluginCardSection =
  | { kind: 'block'; block: RemoteResourceBlock }
  | { kind: 'images'; key: string; urls: string[] };

function cardBlockUrl(block: RemoteResourceBlock): string | undefined {
  const url = (block.data as { url?: unknown } | undefined)?.url;
  return typeof url === 'string' ? url : undefined;
}

export function pluginCardShowsUrl(blocks: readonly RemoteResourceBlock[], url: string): boolean {
  return blocks.some((block) => cardBlockUrl(block) === url);
}

/**
 * URLs the message shows outside any card. Read from the tool results themselves, in order, so it does
 * not depend on what the media list still holds, and the first result that returns a URL decides
 * where it lives (the same rule `dedupeToolMediaByUrl` uses for the copy shown outside the card).
 */
export function urlsShownOutsideCard(toolResults: readonly string[]): string[] {
  const seen = new Set<string>();
  const outside: string[] = [];
  for (const result of toolResults) {
    for (const entry of extractPayloadToolResultMedia(result)) {
      if (seen.has(entry.url)) continue;
      seen.add(entry.url);
      if (!entry.cardId) outside.push(entry.url);
    }
  }
  return outside;
}

export function pluginCardSections(blocks: readonly RemoteResourceBlock[], excludedUrls: readonly string[]): PluginCardSection[] {
  const sections: PluginCardSection[] = [];
  let run: RemoteResourceBlock[] = [];
  const flush = () => {
    if (run.length > 1) sections.push({ kind: 'images', key: run[0].id, urls: run.map((block) => cardBlockUrl(block)!) });
    else if (run.length === 1) sections.push({ kind: 'block', block: run[0] });
    run = [];
  };
  for (const block of blocks) {
    const url = cardBlockUrl(block);
    if (url && excludedUrls.includes(url)) continue;
    if (managedToolMediaKind(url) === 'image') {
      run.push(block);
      continue;
    }
    flush();
    sections.push({ kind: 'block', block });
  }
  flush();
  return sections;
}

export function PluginCardImageGrid({ urls, label, open, renderThumbnail }: {
  urls: readonly string[];
  label: (index: number) => string;
  open?: (url: string) => void;
  renderThumbnail: (url: string) => ReactNode;
}) {
  const columns = urls.length === 2 || urls.length === 4 ? 2 : 3;
  const rows = Array.from({ length: Math.ceil(urls.length / columns) }, (_, row) => row * columns);
  return (
    <View style={styles.grid} testID="message.pluginCardImageGrid">
      {rows.map((start) => (
        <View key={start} style={styles.row}>
          {Array.from({ length: columns }, (_, column) => {
            const index = start + column;
            const url = urls[index];
            return url ? (
              <MessageContentOpenButton key={url} accessibilityLabel={label(index)} onPress={open ? () => open(url) : undefined}
                style={styles.tile}>
                {renderThumbnail(url)}
              </MessageContentOpenButton>
            ) : <View key={index} style={styles.tile} />;
          })}
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  grid: { alignSelf: 'stretch', gap: spacing.xs },
  row: { flexDirection: 'row', gap: spacing.xs },
  tile: { aspectRatio: 1, flex: 1 },
});
