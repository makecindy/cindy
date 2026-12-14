import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  COMPOSER_SINGLE_LINE_HEIGHT,
  COMPOSER_TEXT_LINE_HEIGHT,
  COMPOSER_TEXT_OPTICAL_OFFSET_Y,
  COMPOSER_TEXT_PADDING_BOTTOM,
  COMPOSER_TEXT_PADDING_TOP,
  COMPOSER_TEXT_VERTICAL_PADDING,
  composerTextPaddingForPlatform,
} from '@/session/composerTextMetrics';

const ROOT = process.cwd();
const METRICS = 'src/session/composerTextMetrics.ts';
const COMPOSER_ROW = 'src/session/MobileComposerInputRow.tsx';
const RICH_INPUT_HTML = 'src/session/composerRichInputHtml.ts';
const COMPOSER_PAGES = ['app/sessions/new.tsx', 'app/sessions/[sessionId].tsx'];
const DRAFT_TEXT_STYLES = ['voiceDraftText', 'voiceDraftListeningText'];

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
}

function styleBlock(source: string, name: string): string {
  const match = new RegExp(`\\n {2}${name}:\\s*\\{([^}]*)\\}`).exec(source);
  expect(match, `未找到样式 ${name}`).not.toBeNull();
  return match![1];
}

describe('composer voice draft text metrics', () => {
  it('derives the shared composer metrics from the design tokens', () => {
    const source = read(METRICS);
    expect(source).toContain('export const COMPOSER_TEXT_FONT_SIZE = typeScale.bodySmall;');
    expect(source).toContain('export const COMPOSER_TEXT_LINE_HEIGHT = lineHeight.body;');
    expect(source).toContain('export const COMPOSER_TEXT_HORIZONTAL_PADDING = spacing.xs;');
    expect(source).not.toMatch(/from 'react-native'/);
  });

  it('exposes the shared metrics as the composer row draft text style', () => {
    const source = read(COMPOSER_ROW);
    expect(source).toContain('export const MOBILE_COMPOSER_DRAFT_TEXT_STYLE = COMPOSER_TEXT_STYLE;');
    expect(source).toContain('export const MOBILE_COMPOSER_INPUT_LINE_HEIGHT = COMPOSER_TEXT_LINE_HEIGHT;');
  });

  it('optically lowers composer glyphs without changing the single-line height', () => {
    expect(COMPOSER_TEXT_OPTICAL_OFFSET_Y).toBe(3);
    expect(COMPOSER_TEXT_PADDING_TOP).toBe(6);
    expect(COMPOSER_TEXT_PADDING_BOTTOM).toBe(0);
    expect(COMPOSER_TEXT_PADDING_TOP + COMPOSER_TEXT_PADDING_BOTTOM)
      .toBe(COMPOSER_TEXT_VERTICAL_PADDING * 2);
    expect(COMPOSER_SINGLE_LINE_HEIGHT)
      .toBe(COMPOSER_TEXT_LINE_HEIGHT + COMPOSER_TEXT_PADDING_TOP + COMPOSER_TEXT_PADDING_BOTTOM);
  });

  it('keeps the optical offset iOS-only because Android has different font padding', () => {
    expect(composerTextPaddingForPlatform('ios')).toEqual({ top: 6, bottom: 0 });
    expect(composerTextPaddingForPlatform('android')).toEqual({ top: 3, bottom: 3 });
    expect(composerTextPaddingForPlatform('default')).toEqual({ top: 3, bottom: 3 });
    expect(composerTextPaddingForPlatform('ios', { optical: false })).toEqual({ top: 3, bottom: 3 });
  });

  it('renders the real composer TextInput with the shared metrics', () => {
    const composerRowSource = read(COMPOSER_ROW);
    const block = styleBlock(composerRowSource, 'input');
    expect(composerRowSource).toContain("from '@/session/composerTextPlatformMetrics'");
    expect(composerRowSource).toContain('const geometricSingleLine = !cardLayout;');
    expect(composerRowSource).not.toContain('const geometricSingleLine = !cardLayout && !multilineShape;');
    expect(block).toContain('...COMPOSER_TEXT_STYLE');
    expect(block).toContain('paddingBottom: COMPOSER_TEXT_PADDING_BOTTOM');
    expect(block).toContain('paddingHorizontal: COMPOSER_TEXT_HORIZONTAL_PADDING');
    expect(block).toContain('paddingTop: COMPOSER_TEXT_PADDING_TOP');
  });

  it('renders the WebView rich composer with the shared metrics instead of CSS literals', () => {
    const source = read(RICH_INPUT_HTML);
    expect(source).toContain('font-size: ${COMPOSER_TEXT_FONT_SIZE}px');
    expect(source).toContain('line-height: ${COMPOSER_TEXT_LINE_HEIGHT}px');
    expect(source).toContain('padding: ${composerTextPadding.top}px ${COMPOSER_TEXT_HORIZONTAL_PADDING}px ${composerTextPadding.bottom}px');
    const editorBlock = /#editor \{([^}]*)\}/.exec(source)?.[1] ?? '';
    expect(editorBlock).not.toMatch(/font-size:\s*\d/);
    expect(editorBlock).not.toMatch(/line-height:\s*\d/);
  });

  it('keeps every voice draft overlay text on the shared draft text style', () => {
    for (const rel of COMPOSER_PAGES) {
      const source = read(rel);
      for (const name of DRAFT_TEXT_STYLES) {
        const block = styleBlock(source, name);
        expect(block, `${rel} ${name} 必须复用输入框档位`).toContain('...MOBILE_COMPOSER_DRAFT_TEXT_STYLE');
        expect(block, `${rel} ${name} 不得自带字号 / 行高`).not.toMatch(/fontSize|lineHeight/);
      }
      const overlayContent = styleBlock(source, 'voiceDraftOverlayContent');
      expect(overlayContent, `${rel} 覆盖层底部内边距必须与输入框同源`)
        .toContain('paddingBottom: COMPOSER_TEXT_PADDING_BOTTOM');
      expect(overlayContent, `${rel} 覆盖层水平内边距必须与输入框同源`)
        .toContain('paddingHorizontal: COMPOSER_TEXT_HORIZONTAL_PADDING');
      expect(overlayContent, `${rel} 覆盖层顶部内边距必须与输入框同源`)
        .toContain('paddingTop: COMPOSER_TEXT_PADDING_TOP');
      expect(source, `${rel} 收起展示态听写覆盖层必须切到几何居中`)
        .toContain('!composerCardActive && styles.voiceDraftOverlayContentGeometric');
      expect(source, `${rel} 几何居中不得再看收起前的多行/manual 判定`)
        .not.toContain('!composerCardActive && !composerInputIsMultiline && styles.voiceDraftOverlayContentGeometric');
    }
  });

  it('keeps iOS dictation height stable and preserves the Android overlay touch target', () => {
    const row = read(COMPOSER_ROW);
    expect(row).toContain('export const MOBILE_COMPOSER_MIN_TOUCH_TARGET = 44;');
    expect(row).toContain('Math.max(inputFrameHeight, inputFrameMinHeight)');
    expect(row).toContain('resolvedInputFrameHeight != null && { height: resolvedInputFrameHeight }');
    for (const rel of COMPOSER_PAGES) {
      expect(read(rel), `${rel} 仅 Android 听写覆盖层需要额外的最小高度`)
        .toContain("inputFrameMinHeight={Platform.OS !== 'ios' && voiceIsListening ? MOBILE_COMPOSER_MIN_TOUCH_TARGET : undefined}");
    }
  });

  it('forbids page-level font overrides on the composer input', () => {
    for (const rel of COMPOSER_PAGES) {
      expect(read(rel), `${rel} 不得再用页面样式覆盖输入框字号 / 行高`)
        .not.toContain('sessionComposerInput');
    }
  });
});
