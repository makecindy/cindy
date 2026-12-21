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
  it('keeps Bot surfaces on the shared radius, unified locate highlight, overlay, and zero-shadow system', () => {
    for (const { file, source } of botUiSources()) {
      expect(source, `${file} must use the 8px/12px/pill radius scale`).not.toMatch(
        /rounded-(?:md|2xl|3xl)/,
      );
      if (file === 'BotGroupTimelineItem.tsx') {
        const unifiedOverlay = /<div data-group-locate-highlight \{\.\.\.\{ \[SHARE_EXCLUDE_ATTR\]: '' \}\} hidden aria-hidden className="chat-message-locate-overlay pointer-events-none absolute -inset-x-2 -z-10 rounded-xl" \/>/g;
        expect(source.match(unifiedOverlay)).toHaveLength(1);
      }
      expect(source, `${file} must stay shadow-free`).not.toMatch(
        /(?:^|[\s"'])drop-shadow-|(?:^|[\s"'])shadow(?:-|[\s"'])/m,
      );
      expect(source, `${file} must not introduce a second message locate highlight style`).not.toMatch(
        /\bflashThreadTarget\b|\bFLASH_CLASSES\b|\bCHAT_MESSAGE_LOCATE_HIGHLIGHT_CLASS\b/,
      );
      expect(source, `${file} must use the shared modal scrim`).not.toMatch(
        /bg-black\/|backdrop-blur|overlay-modal/,
      );
    }
  });
});
