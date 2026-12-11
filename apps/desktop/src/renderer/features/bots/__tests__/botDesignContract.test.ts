import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const featureRoot = path.resolve(__dirname, '..');

function botUiSources(): Array<{ file: string; source: string }> {
  return readdirSync(featureRoot)
    .filter((file) => file.endsWith('.tsx'))
    .map((file) => ({
      file,
      source: readFileSync(path.join(featureRoot, file), 'utf8'),
    }));
}

describe('Cindy Bots design contract', () => {
  it('keeps Bot surfaces on the shared radius, overlay, and zero-shadow system', () => {
    for (const { file, source } of botUiSources()) {
      expect(source, `${file} must use the 8px/12px/pill radius scale`).not.toMatch(
        /rounded-(?:md|2xl|3xl)/,
      );
      const mentionOverlay = /<div data-group-locate-highlight hidden aria-hidden className="pointer-events-none absolute inset-x-0 -z-10 rounded-lg bg-\[var\(--surface-elevated\)\] shadow-\[shadow:var\(--shadow-menu\)\]" \/>/g;
      const surfaceSource = file === 'BotGroupTimelineItem.tsx'
        ? source.replace(mentionOverlay, '')
        : source;
      if (file === 'BotGroupTimelineItem.tsx') expect(source.match(mentionOverlay)).toHaveLength(1);
      expect(surfaceSource, `${file} must stay shadow-free outside the transient mention overlay`).not.toMatch(
        /(?:^|[\s"'])drop-shadow-|(?:^|[\s"'])shadow(?:-|[\s"'])/m,
      );
      expect(source, `${file} must use the shared modal scrim`).not.toMatch(
        /bg-black\/|backdrop-blur|overlay-modal/,
      );
    }
  });
});
