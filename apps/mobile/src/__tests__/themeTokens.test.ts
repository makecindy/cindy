import { describe, expect, it } from 'vitest';
import {
  darkColors,
  fontWeight,
  homeAvatarRingGeometry,
  iconSize,
  iconStroke,
  lightColors,
  lineHeight,
  motionDuration,
  palettes,
  resolveHomeAvatarRingPalette,
  resolveThemeColors,
  textStyles,
  typeScale,
  type ThemeColors,
} from '@/theme/tokens';

import { contrastRatio, hexToRgb } from './wallpaperContrast';

describe('theme tokens', () => {
  it('keeps friendly status inks distinct and legible on light and dark surfaces', () => {
    for (const mode of ['light', 'dark'] as const) {
      expect(resolveThemeColors(mode, false)).toBe(palettes[mode]);
      const colors = resolveThemeColors(mode, true);
      expect(new Set([colors.statusReady, colors.warningFg, colors.statusError]).size).toBe(3);
      for (const ink of [colors.statusReady, colors.statusDone, colors.statusConnecting, colors.statusOffline,
        colors.statusUnavailable, colors.statusAwaiting, colors.statusAccent, colors.statusError, colors.warningFg,
        colors.toolRunning, colors.toolDone, colors.toolError, colors.taskDone]) {
        for (const surface of [colors.surface, colors.surfaceElevated, colors.surfaceChip, colors.chatCodeSurface]) {
          expect(contrastRatio(ink, surface)).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it('home avatar ring stops stay anchored to status inks, legible and color-blind safe', () => {
    const hue = (hex: string) => {
      const [r, g, b] = hexToRgb(hex).map((v) => v / 255);
      const max = Math.max(r, g, b);
      const delta = max - Math.min(r, g, b);
      const h = max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
      return (h * 60 + 360) % 360;
    };
    for (const mode of ['light', 'dark'] as const) {
      for (const friendly of [false, true]) {
        const inks = resolveThemeColors(mode, friendly);
        const ring = resolveHomeAvatarRingPalette(mode, friendly);
        expect(ring.comet.rimOpacity).toBeGreaterThan(0);
        expect(ring.comet.rimOpacity).toBeLessThanOrEqual(1);
        expect(ring.comet.washOpacity).toBeGreaterThan(0);
        expect(ring.comet.washOpacity).toBeLessThanOrEqual(1);
        if (friendly) {
          expect(ring.comet.spectrum).toContain(inks.warningFg);
          for (const stop of ring.comet.spectrum) {
            expect(hue(stop), `${mode} friendly comet ${stop}`).toBeGreaterThanOrEqual(25);
            expect(hue(stop), `${mode} friendly comet ${stop}`).toBeLessThanOrEqual(55);
            for (const surface of [inks.surface, inks.surfaceElevated]) {
              expect(contrastRatio(stop, surface), `${mode} friendly comet ${stop}`).toBeGreaterThanOrEqual(3);
            }
          }
        } else {
          expect(ring.comet.spectrum).toHaveLength(8);
        }
      }
    }
    for (const geometry of Object.values(homeAvatarRingGeometry)) {
      expect(geometry.inset).toBe(0);
      expect(geometry.cometRim).toBeGreaterThan(0);
    }
    for (const colors of [lightColors, darkColors]) {
      expect(colors.avatarMonochromeDesaturate).toBe('#808080');
      expect(colors.avatarMonochromePhotoVeil).toMatch(/^rgba\(/);
      expect(colors.avatarMonochromeMonogramVeil).toMatch(/^rgba\(/);
    }
  });

  it('file tile micro labels meet normal-text contrast on both attachment surfaces', () => {
    for (const colors of [lightColors, darkColors]) {
      for (const background of [colors.surface, colors.surfaceElevated]) {
        expect(contrastRatio(colors.textPrimary, background)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
  it('light / dark 色板 key 集合完全一致', () => {
    expect(Object.keys(lightColors).sort()).toEqual(Object.keys(darkColors).sort());
  });

  it('palettes 指向同一份 light / dark 对象', () => {
    expect(palettes.light).toBe(lightColors);
    expect(palettes.dark).toBe(darkColors);
  });

  it('语义动效例外与 DESIGN.md §14.4 保持一致', () => {
    expect(motionDuration.spinnerCycle).toBe(1000);
    expect(motionDuration.homeAvatarBeamCycle).toBe(3400);
    expect(motionDuration.sidebarTitleMarqueePerViewport).toBe(2400);
  });

  it('每个颜色 token 都是非空字符串(login 登录皮嵌套组下钻)', () => {
    for (const palette of [lightColors, darkColors]) {
      for (const [key, value] of Object.entries(palette)) {
        if (key === 'login') {
          for (const [loginKey, loginValue] of Object.entries(
            value as Record<string, string>,
          )) {
            expect(typeof loginValue, `login.${loginKey}`).toBe('string');
            expect(loginValue.length, `login.${loginKey}`).toBeGreaterThan(0);
          }
          continue;
        }
        expect(typeof value, key).toBe('string');
        expect((value as string).length, key).toBeGreaterThan(0);
      }
    }
  });

  it('状态四色跨 light / dark 一致(设计定稿 2026-07-17:running #EA6B17 / awaiting #19D2C1 / error #D91F37 / done #2AAE5B)', () => {
    expect(darkColors.statusReady).toBe(lightColors.statusReady);
    expect(darkColors.statusAccent).toBe(lightColors.statusAccent);
    expect(darkColors.statusRecording).toBe(lightColors.statusRecording);
    expect(darkColors.statusAwaiting).toBe(lightColors.statusAwaiting);
    expect(darkColors.statusError).toBe(lightColors.statusError);
    expect(darkColors.statusDone).toBe(lightColors.statusDone);
    expect(lightColors.statusAccent).toBe('#EA6B17');
    expect(lightColors.statusAwaiting).toBe('#19D2C1');
    expect(lightColors.statusError).toBe('#D91F37');
    expect(lightColors.statusDone).toBe('#2AAE5B');
    expect(lightColors.statusRecording).toBe('#D91F37');
    expect(lightColors.statusReady).toBe('#19D2C1');
    expect(lightColors.permAutoAccent).toBe('#417CDD');
    expect(darkColors.permAutoAccent).toBe('#417CDD');
  });

  it('房主皇冠使用醒目的金色语义 token并跨 light / dark 一致', () => {
    expect(lightColors.warningFg).toBe('#F3A115');
    expect(darkColors.warningFg).toBe('#F3A115');
  });

  it('CTA 契约:中性反相(light 深底浅字 / dark 浅底深字),对比度 ≥4.5:1(用户红色新规 2026-07-17)', () => {
    expect(lightColors.cta).toBe('#0F0F0F');
    expect(darkColors.cta).toBe('#EDEDED');
    expect(lightColors.ctaText).toBe('#FFFFFF');
    expect(darkColors.ctaText).toBe('#121212');
    expect(darkColors.cta).not.toBe(lightColors.cta);
    expect(darkColors.ctaText).not.toBe(lightColors.ctaText);
    expect(contrastRatio(lightColors.ctaText, lightColors.cta)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(darkColors.ctaText, darkColors.cta)).toBeGreaterThanOrEqual(4.5);
  });

  it('行内 code 压暗档:比正文淡但仍过 AA 4.5:1', () => {
    expect(lightColors.chatInlineCodeText).toBe('#686864');
    expect(darkColors.chatInlineCodeText).toBe('#999999');
    for (const palette of [lightColors, darkColors]) {
      const dim = contrastRatio(palette.chatInlineCodeText, palette.surface);
      expect(dim).toBeGreaterThanOrEqual(4.5);
      expect(dim).toBeLessThan(contrastRatio(palette.textPrimary, palette.surface));
      expect(palette.chatInlineCodeText).not.toBe(palette.textSecondary);
    }
  });

  it('毛玻璃 token 契约(R1 audit 模式1/3,E4M 新增 surfaceTranslucentSidebar / surfaceGlassPanel)', () => {
    expect(lightColors.surfaceTranslucentSidebar).toBe('rgba(255, 255, 252, 0.90)');
    expect(darkColors.surfaceTranslucentSidebar).toBe('rgba(10, 10, 10, 0.85)');
    expect(lightColors.surfaceGlassPanel).toBe('#FFFFFC');
    expect(darkColors.surfaceGlassPanel).toBe('#242424');
    expect(lightColors.overlay).toBe('rgba(38, 38, 38, 0.35)');
    expect(darkColors.overlay).toBe('rgba(0, 0, 0, 0.45)');
  });

  it('文字层级:正文 → 二级 → 三级由深到浅,在所在底色上都 ≥ 4.5:1(2026-09-26 移动端色板)', () => {
    for (const palette of [lightColors, darkColors]) {
      const planes = [palette.surface, palette.surfaceElevated, palette.surfaceChip, palette.chatCodeSurface];
      const tiers = [palette.textPrimary, palette.textSecondary, palette.textTertiary];
      for (const plane of planes) {
        const ratios = tiers.map((tier) => contrastRatio(tier, plane));
        for (const ratio of ratios) expect(ratio).toBeGreaterThanOrEqual(4.5);
        expect(ratios[0]).toBeGreaterThan(ratios[1]);
        expect(ratios[1]).toBeGreaterThan(ratios[2]);
      }
    }
  });

  it('占位字专用档:比三级更淡,但在可承载输入框的底色上仍 ≥ 3:1(2026-09-27 用户定稿)', () => {
    expect(lightColors.textPlaceholder).toBe('#858581');
    expect(darkColors.textPlaceholder).toBe('#757575');
    for (const palette of [lightColors, darkColors]) {
      const planes = [palette.surface, palette.surfaceElevated, palette.surfaceChip];
      for (const plane of planes) {
        const ratio = contrastRatio(palette.textPlaceholder, plane);
        expect(ratio).toBeGreaterThanOrEqual(3);
        expect(ratio).toBeLessThan(contrastRatio(palette.textTertiary, plane));
      }
    }
  });

  it('共享任务确认钮前景并入中性反色(纯白 / #121212),红底上 ≥ 4.5:1', () => {
    expect(lightColors.sharedTaskConfirmForeground).toBe(lightColors.ctaText);
    expect(darkColors.sharedTaskConfirmForeground).toBe(darkColors.ctaText);
    for (const palette of [lightColors, darkColors]) {
      expect(contrastRatio(palette.sharedTaskConfirmForeground, palette.sharedTaskConfirmBackground)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('跟随关系:文档声明「跟随」的 token 与被跟随者同值,吸顶层是页面色加透明度', () => {
    const rgbOf = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ');
    for (const palette of [lightColors, darkColors]) {
      expect(palette.errorText).toBe(palette.textPrimary);
      expect(palette.errorBorder).toBe(palette.borderStrong);
      expect(palette.chatInlineCodeText).toBe(palette.textTertiary);
      for (const layer of [palette.surfaceTranslucent, palette.chatHeaderSurface]) {
        expect(layer.startsWith(`rgba(${rgbOf(palette.surface)}, `)).toBe(true);
      }
    }
  });

  it('M1 mobile 专用 token 契约: list / chat / sheet / caret 双模式精确值', () => {
    expect(lightColors.surfaceListRow).toBe('#FFFFFC');
    expect(darkColors.surfaceListRow).toBe('#1E1E1E');
    expect(lightColors.surfaceListExpanded).toBe('#EAEAE6');
    expect(darkColors.surfaceListExpanded).toBe('#121212');
    expect(lightColors.activeGlyph).toBe('#DF0C27');
    expect(darkColors.activeGlyph).toBe('#A61629');
    expect(lightColors.homeListFabBorder).toBe('transparent');
    expect(darkColors.homeListFabBorder).toBe('#FFFFFF');
    expect(lightColors.chatHeaderSurface).toBe('rgba(249, 249, 246, 0.90)');
    expect(darkColors.chatHeaderSurface).toBe('rgba(18, 18, 18, 0.80)');
    expect(lightColors.chatHeaderDivider).toBe('#CCCCC8');
    expect(darkColors.chatHeaderDivider).toBe('rgba(255, 255, 255, 0.08)');
    expect(lightColors.chatCodeSurface).toBe('#F1F1EC');
    expect(darkColors.chatCodeSurface).toBe('#1A1A1A');
    expect(lightColors.chatCodeBorder).toBe('#CCCCC8');
    expect(darkColors.chatCodeBorder).toBe('#383838');
    expect(lightColors.inputCaret).toBe('#417CDD');
    expect(darkColors.inputCaret).toBe('#417CDD');
    expect(lightColors.sheetSurface).toBe('rgba(249, 249, 246, 0.96)');
    expect(darkColors.sheetSurface).toBe('rgba(28, 28, 28, 0.96)');
    expect(lightColors.sheetActionSurface).toBe('#FFFFFC');
    expect(darkColors.sheetActionSurface).toBe('#262626');
    expect(lightColors.sheetActionBorder).toBe('#CCCCC8');
    expect(darkColors.sheetActionBorder).toBe('#383838');
    expect(lightColors.sheetGrabber).toBe('#C2C2BE');
    expect(darkColors.sheetGrabber).toBe('#5C5C5C');
    expect(lightColors.destructive).toBe('#f43d3f');
    expect(darkColors.destructive).toBe('#f43d3f');
  });

  it('M4 app 内 splash 专用 token 契约:品牌红只服务 splash,不回流普通 CTA', () => {
    expect(lightColors.brandSplashBackground).toBe('#DF0C27');
    expect(darkColors.brandSplashBackground).toBe('#DF0C27');
    expect(lightColors.brandSplashForeground).toBe('#FFFFFF');
    expect(darkColors.brandSplashForeground).toBe('#FFFFFF');
    expect(lightColors.brandSplashMuted).toBe('rgba(255, 255, 255, 0.82)');
    expect(darkColors.brandSplashMuted).toBe('rgba(255, 255, 255, 0.82)');
    expect(lightColors.cta).not.toBe(lightColors.brandSplashBackground);
    expect(darkColors.cta).not.toBe(darkColors.brandSplashBackground);
  });

  it('Beta 渠道状态徽标使用跨主题固定红底白字,且小字对比度 ≥4.5:1', () => {
    expect(lightColors.betaChannelBadgeBackground).toBe('#DF0C27');
    expect(darkColors.betaChannelBadgeBackground).toBe('#DF0C27');
    expect(lightColors.betaChannelBadgeForeground).toBe('#FFFFFF');
    expect(darkColors.betaChannelBadgeForeground).toBe('#FFFFFF');
    expect(contrastRatio(
      lightColors.betaChannelBadgeForeground,
      lightColors.betaChannelBadgeBackground,
    )).toBeGreaterThanOrEqual(4.5);
  });

  it('typeScale 严格单调递增', () => {
    const sizes = Object.values(typeScale);
    for (let i = 1; i < sizes.length; i += 1) {
      expect(sizes[i]).toBeGreaterThan(sizes[i - 1]);
    }
  });

  it('lineHeight / iconSize 各号均为正数', () => {
    for (const value of [...Object.values(lineHeight), ...Object.values(iconSize)]) {
      expect(value).toBeGreaterThan(0);
    }
  });

  it('字号阶梯保留原档并登记 V9 邀请标题 22pt（2026-10-28 用户定稿）', () => {
    expect(Object.values(typeScale)).toEqual([11, 12, 13, 15, 16, 17, 18, 20, 22, 24, 30, 40]);
    expect(typeScale.bodySmall).toBe(15);
    expect(lineHeight.bodySmall).toBe(20);
    expect(textStyles.bodySmall).toEqual({ fontSize: 15, lineHeight: 20 });
    expect(Object.keys(typeScale)).not.toContain('listBody');
    expect(Object.keys(typeScale)).not.toContain('listTitle');
    expect(Object.keys(typeScale)).not.toContain('code');
    expect(Object.keys(lineHeight)).not.toContain('listTitleCompact');
    expect(iconSize.listGlyph).toBe(21);
  });

  it('fontWeight 只暴露四档字符串(bold 仅限 login 品牌 hero)', () => {
    expect(fontWeight).toEqual({ regular: '400', medium: '500', semibold: '600', bold: '700' });
  });

  it('ThemeColors 类型与运行时 key 对齐(编译期保证)', () => {
    const sample: ThemeColors = lightColors;
    expect(sample.surface).toBe(lightColors.surface);
  });
});
