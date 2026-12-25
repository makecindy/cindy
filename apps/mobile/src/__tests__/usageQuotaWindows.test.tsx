// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MobileUsageWidgetSource as Source } from '@cindy/maker-shared/device-link-contract';
import { UsageQuotaColumns } from '@/widgets/UsageQuotaColumns';

const native = vi.hoisted(() => ({ os: 'ios' }));

vi.mock('react-native', () => ({
  Platform: { get OS() { return native.os; } },
  Pressable: ({ children }: { children?: ReactNode }) => <button>{children}</button>,
  StyleSheet: { create: (styles: unknown) => styles },
  View: ({ children, style, accessibilityLabel }: { children?: ReactNode; style?: Record<string, unknown>; accessibilityLabel?: string }) =>
    <div data-style={JSON.stringify(style)} aria-label={accessibilityLabel}>{children}</div>,
}));
vi.mock('react-native-svg', () => ({
  default: ({ opacity, children }: { opacity?: number; children?: ReactNode }) => <i data-tube-opacity={opacity}>{children}</i>,
  G: ({ children }: { children?: ReactNode }) => children,
  Rect: ({ fill }: { fill?: string }) => <b data-liquid={fill} />,
  Path: ({ d, stroke, strokeOpacity, strokeDasharray }: {
    d?: string; stroke?: string; strokeOpacity?: number; strokeDasharray?: string;
  }) => <path data-path={d} data-stroke={stroke} data-opacity={strokeOpacity == null ? '' : String(strokeOpacity)}
    data-dash={strokeDasharray ?? ''} />,
  Defs: () => null, ClipPath: () => null, LinearGradient: () => null, Stop: () => null,
}));
vi.mock('lucide-react-native', () => ({ ChevronRight: () => null }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children?: ReactNode }) => <span>{children}</span> }));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: new Proxy({}, { get: (_, token) => token }), mode: 'light' }),
  useThemedStyles: () => ({}),
  iconSize: { xs: 12, sm: 14, md: 16, lg: 18, xl: 22 },
  iconStroke: { regular: 2 },
}));
vi.mock('@/session/MobileProviderMark', () => ({ MobileProviderMark: () => null }));
vi.mock('@/widgets/usageOpeningMotion', () => ({
  CountUp: ({ text }: { text: string }) => <span>{text}</span>,
  OpeningLiquid: () => null,
  TUBE_STAGGER: 0,
}));

const strings = { 'durationShort.hours': '{{h}}h', 'durationShort.days': '{{d}}d' };
const base: Source = {
  id: 'plan', kind: 'subscription', name: 'Claude Pro', logo: 'claude', monogram: 'C',
  value: '60', unit: '%', label: null, level: 'normal', fill: 0.6, reserve: false,
  emphasized: false, when: '', resetsAtMs: null, shortFill: 0.05, weekFill: 0.6,
};

function render(source: Partial<Source>, compact = false) {
  return renderToStaticMarkup(<UsageQuotaColumns sources={[{ ...base, ...source }]} strings={strings} compact={compact} />);
}

function markers(html: string) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return [...doc.querySelectorAll('path[data-opacity="0.9"]')].map(node => {
    const d = node.getAttribute('data-path') ?? '';
    return {
      y: Number(d.match(/^M[\d.]+,([\d.]+)/)?.[1]),
      stroke: node.getAttribute('data-stroke'),
      path: d,
    };
  });
}

function markFor(html: string, stroke: 'textPrimary' | 'textSecondary') {
  const mark = markers(html).find(item => item.stroke === stroke);
  expect(mark, stroke).toBeTruthy();
  return mark!;
}

afterEach(() => { native.os = 'ios'; });

describe('iOS usage overview two-window tube marks', () => {
  it('shows 5h 5% and 7d 60% on one scale', () => {
    const html = render({});
    const body = new DOMParser().parseFromString(html, 'text/html').body;
    expect(body.textContent).toContain('5h 5%');
    expect(body.textContent).toContain('7d 60%');
    expect(markers(html)).toHaveLength(2);
    const short = markFor(html, 'textPrimary');
    const week = markFor(html, 'textSecondary');
    expect(short.y).toBeCloseTo(82 - 3 - 76 * 0.05, 3);
    expect(week.y).toBeCloseTo(82 - 3 - 76 * 0.6, 3);
    expect(short.path).toMatch(/^M3,[\d.]+ H[\d.]+$/);
    expect(week.path).toMatch(/^M[\d.]+,[\d.]+ H29$/);
  });

  it('sizes both marks with the tube scale when short is above weekly', () => {
    const html = render({ shortFill: 0.8, weekFill: 0.4, value: '40' });
    const body = new DOMParser().parseFromString(html, 'text/html').body;
    expect(body.textContent).toContain('5h 80%');
    expect(body.textContent).toContain('7d 40%');
    expect(markers(html)).toHaveLength(2);
    const short = markFor(html, 'textPrimary');
    const week = markFor(html, 'textSecondary');
    expect(short.y).toBeLessThan(week.y);
    expect(short.y).toBeCloseTo(82 - 3 - 76 * 0.8, 3);
    expect(week.y).toBeCloseTo(82 - 3 - 76 * 0.4, 3);
  });

  it('keeps both labels and distinct marks when the windows are equal', () => {
    const html = render({ shortFill: 0.4, weekFill: 0.4, value: '40' });
    const body = new DOMParser().parseFromString(html, 'text/html').body;
    expect(body.textContent).toContain('5h 40%');
    expect(body.textContent).toContain('7d 40%');
    expect(markers(html)).toHaveLength(2);
    const short = markFor(html, 'textPrimary');
    const week = markFor(html, 'textSecondary');
    expect(short.y).toBeCloseTo(week.y, 5);
    expect(short.stroke).not.toBe(week.stroke);
    expect(short.path).not.toBe(week.path);
  });

  it('marks an exhausted short window at the bottom while keeping the weekly mark', () => {
    const html = render({ shortFill: 0, weekFill: 0.6, value: '0', fill: 0, cycleFill: 0.6 });
    const body = new DOMParser().parseFromString(html, 'text/html').body;
    expect(body.textContent).toContain('5h 0%');
    expect(body.textContent).toContain('7d 60%');
    expect(markers(html)).toHaveLength(2);
    expect(markFor(html, 'textPrimary').y).toBeCloseTo(82 - 3 - 0.5, 3);
    expect(markFor(html, 'textSecondary').y).toBeCloseTo(82 - 3 - 76 * 0.6, 3);
  });

  it('draws marks without percentage labels in compact columns and keeps them for screen readers', () => {
    const html = render({}, true);
    const body = new DOMParser().parseFromString(html, 'text/html').body;
    expect(markers(html)).toHaveLength(2);
    expect(body.textContent).not.toContain('5h 5%');
    expect(body.querySelector('[aria-label]')?.getAttribute('aria-label')).toContain('5h 5%');
    expect(body.querySelector('[aria-label]')?.getAttribute('aria-label')).toContain('7d 60%');
  });

  it.each([
    ['old snapshots', { shortFill: undefined, weekFill: undefined }],
    ['only a short window', { weekFill: undefined }],
    ['only a weekly window', { shortFill: undefined }],
  ])('shows no marks or labels for %s', (_name, fields) => {
    const html = render(fields);
    const body = new DOMParser().parseFromString(html, 'text/html').body;
    expect(markers(html)).toEqual([]);
    expect(body.textContent).not.toMatch(/5h|7d/);
  });

  it('leaves non-iOS columns unchanged', () => {
    native.os = 'android';
    const html = render({});
    const body = new DOMParser().parseFromString(html, 'text/html').body;
    expect(markers(html)).toEqual([]);
    expect(body.textContent).not.toMatch(/5h|7d/);
  });
});
