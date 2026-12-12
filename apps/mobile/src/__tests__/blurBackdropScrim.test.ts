import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const readTextLf = (...args: Parameters<typeof readFileSync>): string =>
  String(readFileSync(...args)).replace(/\r\n/g, '\n');

describe('BlurBackdrop scrim 双模式恒深 (用户定稿 2026-07-21)', () => {
  it('scrim 默认走 colors.overlay 深色遮罩 + tint 恒 dark;surface 显式 overlayColor 走主题 tint', () => {
    const src = readTextLf(resolve(process.cwd(), 'src/session/BlurBackdrop.tsx'), 'utf8');

    expect(src).toContain('overlayColor ?? colors.overlay');
    expect(src).not.toContain('colors.surfaceTranslucentSidebar');
    expect(src).toContain('const isScrim = overlayColor === undefined;');
    expect(src).toContain("isScrim ? 'dark' : mode === 'dark' ? 'dark' : 'light'");
  });

  it('兼容弹层保留恒深 BlurBackdrop，Android 原生弹层消费同一遮罩 token', () => {
    const sheetModal = readTextLf(resolve(process.cwd(), 'src/session/SheetModal.tsx'), 'utf8');
    const actionSheet = readTextLf(resolve(process.cwd(), 'src/session/SessionActionSheetFrame.tsx'), 'utf8');
    const nativeSheet = readTextLf(resolve(process.cwd(), 'src/session/SessionActionSheetFrame.android.tsx'), 'utf8');
    expect(sheetModal).toContain('<BlurBackdrop />');
    expect(actionSheet).toContain('<BlurBackdrop />');
    expect(nativeSheet).toContain('scrimColor={colors.overlay}');
    expect(nativeSheet).toContain('containerColor={colors.surfaceElevated}');
    expect(nativeSheet).toContain('colorScheme={mode}');
  });

  it('surface 消费点保留显式浅色 overlayColor(面板表面不染深)', () => {
    const sheetSurface = readTextLf(resolve(process.cwd(), 'src/session/SheetSurface.tsx'), 'utf8');
    const actionSheet = readTextLf(resolve(process.cwd(), 'src/session/SessionActionSheet.tsx'), 'utf8');
    expect(sheetSurface).toContain(
      "overlayColor={variant === 'tasksheet' ? colors.sheetSurface : colors.surfaceGlassPanel}",
    );
    expect(actionSheet).toContain('intensity={32}');
    expect(actionSheet).toContain('overlayColor={colors.sheetActionSurface}');
    const sessionHeader = readTextLf(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8');
    expect(sessionHeader).toContain(
      '<SessionHeaderNativeBlur height=',
    );
  });

  it('colors.overlay 直消费的 scrim/遮罩点统一恒深(ModelPickerSheet/SessionMenuSheet/InlineQueue/ContextSheetMedia/ComposerAttachmentTray)', () => {
    const files = [
      'ModelPickerSheet.tsx',
      'SessionMenuSheet.tsx',
      'PendingSendBubble.tsx',
      'ContextSheetMediaViews.tsx',
      'ComposerAttachmentTray.tsx',
    ];
    for (const f of files) {
      const src = readTextLf(resolve(process.cwd(), `src/session/${f}`), 'utf8');
      expect(src).toContain('colors.overlay');
    }
  });

  it('ImageLightbox 使用主题表面背板，不叠加弹层遮罩', () => {
    const src = readTextLf(resolve(process.cwd(), 'src/session/ImageLightbox.tsx'), 'utf8');
    expect(src).toContain("backgroundColor: colors.surface");
    expect(src).not.toContain('colors.overlay');
  });
});
