import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const readTextLf = (...args: Parameters<typeof readFileSync>): string =>
  String(readFileSync(...args)).replace(/\r\n/g, '\n');

describe('mobile session list drawer', () => {
  const source = () =>
    readTextLf(resolve(process.cwd(), 'src/session/SessionListDrawer.tsx'), 'utf8');

  it('keeps the drawer on design-system tokens with zero shadows and binary radii', () => {
    const text = source();
    expect(text).not.toMatch(/shadow[A-Z]/);
    expect(text).not.toContain('elevation:');
    expect(text).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(text).not.toMatch(/borderRadius:\s*\d/);
    expect(text).toContain('const makeStyles = (colors: ThemeColors) =>');
    expect(text).toContain('useThemedStyles(makeStyles)');
  });

  it('respects the reduce-motion convention (only animate when explicitly false)', () => {
    const text = source();
    expect(text).toContain("import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';");
    expect(text).toContain('reduceMotion === false');
  });

  it('drives all motion through the shared motion tokens (no hardcoded durations)', () => {
    const text = source();
    expect(text).toContain('mobileDrawerSpring');
    expect(text).toContain('const remainingDuration = motionDuration.exit * effective;');
    expect(text).toContain('duration: remainingDuration');
    expect(text).toContain('Easing.bezier(...motionEasing.in)');
    expect(text).not.toMatch(/duration:\s*\d/);
  });

  it('closes on Android hardware back and folds drag offset into the spring animation', () => {
    const text = source();
    expect(text).toContain("BackHandler.addEventListener('hardwareBackPress', () => {");
    expect(text).toContain('Math.max(1, shownWidth + insets.left)');
    expect(text).toContain('progress.value + dragX.value / panelWidth');
    expect(text).toContain('const effective = Math.max(0, Math.min(1, progress.value + dragX.value / panelWidth));');
    expect(text).toContain('progress.value = withSpring(1, { ...mobileDrawerSpring, velocity: velocityX / panelWidth });');
    expect(text).toContain('.activeOffsetX(-16)');
    expect(text).toContain('.failOffsetX(16)');
    expect(text).toContain('.failOffsetY([-16, 16])');
    expect(text).toContain('pointerEvents={handoffShell ? "none" : "auto"}');
    expect(text).not.toContain('sessionDrawer.home');
    const mobileHomeStart = text.indexOf('<MobileHome');
    const mobileHome = text.slice(mobileHomeStart, text.indexOf('/>', mobileHomeStart));
    expect(mobileHome).not.toContain('onDismiss');
    expect(text).toContain('newSessionInHeader={!persistent}');
  });

  it('uses the actual Home instead of maintaining a second list or data controller', () => {
    const text = source();
    const route = readTextLf(resolve(process.cwd(), 'app/devices/index.tsx'), 'utf8');
    const home = readTextLf(resolve(process.cwd(), 'src/session/HomeSurface.tsx'), 'utf8');
    expect(route).toContain("<MobileHome />");
    expect(route).toContain("@/session/HomeSurface");
    expect(text).toContain("import { MobileHome } from './HomeSurface'");
    expect(text).toContain('<MobileHome');
    expect(text).not.toMatch(/<SectionList|DrawerSessionRow|buildMobileHomePresentation|useRemoteSessions/);
    expect(home).toContain('<SectionList');
    expect(home).toContain('renderItem={renderHomeRow}');
    expect(home).toContain('onSelectSession(item)');
    expect(home).toContain('!embedded && usesNativeStackHeader()');
  });

  it('exposes stable testIDs and modal accessibility semantics', () => {
    const text = source();
    for (const testId of [
      'sessionDrawer.overlay',
      'sessionDrawer.scrim',
      'sessionDrawer.panel',
    ]) {
      expect(text).toContain(`testID="${testId}"`);
    }
    expect(text).toContain('accessibilityViewIsModal={mounted && !persistent}');
    expect(text).toContain('if (!open || persistent) return;');
    expect(text).toContain("t('home.drawer.closeA11y')");
    expect(text).toContain('AccessibilityInfo.setAccessibilityFocus(node)');
    expect(text).toContain('ref={homeContentRef}');
    expect(text).toContain('onClosedRef.current?.();');
    expect(text).not.toContain('returnFocusRef');
  });
});
