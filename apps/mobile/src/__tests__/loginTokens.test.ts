import { describe, expect, it } from 'vitest';
import {
  lightColors,
  darkColors,
  loginColors,
  loginGradients,
  loginSizes,
} from '@/theme/tokens';

describe('login token 守护', () => {
  it('登录 token 不进 ThemeColors(跨主题恒定,不随 light/dark 切换)', () => {
    const themeKeys = new Set([...Object.keys(lightColors), ...Object.keys(darkColors)]);
    for (const key of Object.keys(loginColors)) {
      expect(themeKeys.has(key), `loginColors.${key} 不应出现在 ThemeColors`).toBe(false);
    }
  });

  it('loginError 是独立语义 token(#D91F37;不复用 statusError 语义键——值同源但语义分离)', () => {
    expect(loginColors.loginError).toBe('#D91F37');
    expect(Object.prototype.hasOwnProperty.call(loginColors, 'loginError')).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(loginColors, 'statusError')).toBe(false);
  });

  it('品牌 accent 语义冻结(#DF0C27 accent 专用;wave4 改判禁止表达页面背景)', () => {
    expect(loginColors.brandAccent).toBe('#DF0C27');
    expect(loginColors.brandAccentPressed).toBe('#A61629');
    for (const [key, value] of Object.entries(loginColors)) {
      if (value === '#DF0C27') {
        expect(/bg|background/i.test(key), `品牌红 token 命名不得含背景语义: ${key}`).toBe(false);
      }
    }
  });

  it('wave4 面板/描边/链接/渐变关键值冻结', () => {
    expect(loginColors.panelBg).toBe('#FBFBFB');
    expect(loginColors.panelBorder).toBe('#D4D4D4');
    expect(loginColors.primaryButtonBg).toBe('#2A2828');
    expect(loginColors.primaryButtonBorder).toBe('#434343');
    expect(loginColors.linkPressed).toBe('#1A1818');
    expect(loginColors.sloganInk).toBe('#2A2828');
    expect(loginColors.gradientTint).toBe('#F70121');
    expect(loginGradients.radial.layerOpacity).toBe(0.06);
    expect(loginGradients.radial.alphaStop).toBe(0.747);
    expect(loginGradients.linear.layerOpacity).toBe(0.05);
  });

  it('登录尺寸阶梯冻结(figma 750 稿刚性功能区)', () => {
    expect(loginSizes.panelWidth).toBe(680);
    expect(loginSizes.panelHeight).toBe(440);
    expect(loginSizes.panelRadius).toBe(36);
    expect(loginSizes.flowHeight).toBe(560);
    expect(loginSizes.controlWidth).toBe(540);
    expect(loginSizes.controlHeight).toBe(80);
    expect(loginSizes.controlRadius).toBe(40);
    expect(loginSizes.socialSize).toBe(80);
    expect(loginSizes.socialGap).toBe(70);
    expect(loginSizes.methodRowHeight).toBe(100);
    expect(loginSizes.methodRowRadius).toBe(60);
    expect(loginSizes.panelHeight + loginSizes.panelSocialGap + loginSizes.socialSize).toBe(
      loginSizes.flowHeight,
    );
  });
});
