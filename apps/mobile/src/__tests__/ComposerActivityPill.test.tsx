import { renderToStaticMarkup } from 'react-dom/server';
import type { TextProps } from 'react-native';
import { expect, it, vi } from 'vitest';
import { ComposerActivityPill } from '@/session/ComposerActivityPill';
import { fontWeight, lightColors, typeScale } from '@/theme/tokens';

const text = vi.hoisted(() => vi.fn((_props: TextProps) => null));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  StyleSheet: { create: (styles: unknown) => styles },
  View: ({ children }: { children: React.ReactNode }) => children,
  Text: text,
}));
vi.mock('lucide-react-native', () => ({ Sparkles: () => null }));
vi.mock('@/session/BlurBackdrop', () => ({ BlurBackdrop: () => null, FLOATING_CHROME_BLUR_INTENSITY: 0 }));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: lightColors }),
  useThemedStyles: (make: typeof import('@/session/ComposerActivityPill').makeComposerActivityPillStyles) => make(lightColors),
}));

it('uses tabular digits only for the opted-in background count and keeps live announcements', () => {
  renderToStaticMarkup(<ComposerActivityPill label="2 tasks running" live tabularNums />);
  renderToStaticMarkup(<ComposerActivityPill label="Retry 2" live />);
  const [count, retry] = text.mock.calls.map(([props]) => ({
    ...props, style: Object.assign({}, ...(Array.isArray(props.style) ? props.style : [props.style])),
  }));
  expect(retry.style).toMatchObject({ fontSize: typeScale.footnote, fontWeight: fontWeight.medium, color: lightColors.statusAccent });
  expect(retry.style.fontVariant).toBeUndefined();
  expect(count.style).toEqual({ ...retry.style, fontVariant: ['tabular-nums'] });
  expect(count).toMatchObject({ children: '2 tasks running', accessibilityLiveRegion: 'polite', numberOfLines: 1 });
});
