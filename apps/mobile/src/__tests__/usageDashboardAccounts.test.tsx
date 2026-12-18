// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect, vi } from 'vitest';
import type { MobileUsageWidgetSnapshot as Snapshot, MobileUsageWidgetSource as Source } from '@cindy/maker-shared/device-link-contract';
import { UsageQuotaColumns } from '@/widgets/UsageQuotaColumns';
import { DrawerUsage, UsageDashboard } from '@/widgets/UsageDashboard';

const auth = vi.hoisted(() => ({ user: { membershipKind: 'personal' } }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => auth }));
const sync = vi.hoisted(() => ({ state: null as unknown }));
vi.mock('@/widgets/usageWidgetSync', () => ({
  automaticUsageState: () => sync.state, readUsageWidgetStore: () => null, subscribeUsageWidgetStore: () => () => {},
}));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowOptionButton: ({ label }: { label: string }) => <button>{label}</button> }));
vi.mock('@/session/MobileProviderMark', () => ({
  MobileProviderMark: ({ logoKind }: { logoKind?: string }) =>
    logoKind ? <u data-logo-kind={logoKind} /> : null,
}));
const motion = vi.hoisted(() => ({ reduced: true as boolean | null }));
vi.mock('@/hooks/useReduceMotion', () => ({ getCachedReduceMotionEnabled: () => motion.reduced }));
vi.mock('react-native-reanimated', () => ({
  default: { createAnimatedComponent: (component: unknown) => component },
  useSharedValue: (value: unknown) => ({ value }), useAnimatedProps: (props: () => unknown) => props(),
  withTiming: (value: unknown) => value, cancelAnimation: () => {}, Easing: { linear: null },
}));
vi.mock('react-native-svg', () => ({
  default: ({ opacity, children }: { opacity?: number; children?: ReactNode }) => <i data-tube-opacity={opacity}>{children}</i>,
  G: ({ children }: { children?: ReactNode }) => children,
  Rect: ({ fill, fillOpacity }: { fill?: string; fillOpacity?: number }) => <b data-liquid={fill} data-liquid-opacity={fillOpacity} />,
  Path: ({ animatedProps, d }: { animatedProps?: { d: string }; d?: string }) =>
    animatedProps ? <u data-opening={animatedProps.d} /> : d ? <u data-path={d} /> : null,
  Defs: () => null, ClipPath: () => null, LinearGradient: () => null, Stop: () => null,
}));
vi.mock('lucide-react-native', () => ({ ChevronRight: () => null }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, style, numberOfLines }: { children?: ReactNode; style?: unknown; numberOfLines?: number }) =>
    <span data-layout={JSON.stringify(style)} data-lines={numberOfLines}>{children}</span>,
}));
vi.mock('react-native', () => ({
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  View: ({ children, style, accessibilityLabel }: { children?: ReactNode; style?: { backgroundColor?: string }; accessibilityLabel?: string }) =>
    <div data-fill={style?.backgroundColor?.startsWith('taskTag') ? style.backgroundColor : undefined} data-layout={JSON.stringify(style)} aria-label={accessibilityLabel}>{children}</div>,
  Pressable: ({ children }: { children?: ReactNode }) => <button>{children}</button>,
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('@/theme', () => {
  const colors = new Proxy({}, { get: (_, token) => token });
  return {
    useTheme: () => ({ colors }), useThemedStyles: (factory: (input: object) => unknown) => factory(colors),
    iconSize: { sm: 16 },
  };
});

const subscription: Source = { id: 'plan', kind: 'subscription', name: 'Claude Pro', logo: null,
  monogram: 'C', value: '68', unit: '%', label: null, level: 'normal', fill: 0.68, reserve: false,
  emphasized: false, when: '', resetsAtMs: null };
const wallet: Source = { ...subscription, id: 'money', kind: 'balance', name: 'Cindy balance', value: '$0.00', unit: null };
function snapshotOf(sources: Source[], extra: Partial<Snapshot> = {}): Snapshot {
  return { version: 1, generatedAtMs: Date.now(), updatedAtMs: null, locale: 'en', moneySymbol: '$',
    sources, usage: { scope: 'local', days: [], daily: [] }, strings: { today: 'Today' }, ...extra };
}
function render(membershipKind: string, sources: Source[]) {
  auth.user.membershipKind = membershipKind;
  return renderToStaticMarkup(<UsageDashboard snapshot={snapshotOf(sources)} />);
}

describe('usage overview for different account types', () => {
  it('limits the drawer preview after grouping and keeps the original account list for All models', () => {
    const accounts = Array.from({ length: 5 }, (_, i) => ({ ...subscription, id: String(i), name: 'Plan ' + i }));
    const snapshot = snapshotOf(accounts, { routing: { defaultScope: 'merged', allModelsLabel: 'All models',
      scopes: [{ id: 'merged', label: 'Providers', sources: [{ ...subscription, accountCount: 5 }] }] } });
    sync.state = { kind: 'snapshot', snapshot, deviceName: 'Studio' };
    const drawer = () => renderToStaticMarkup(<DrawerUsage onOpen={() => {}} />);
    expect(drawer()).toContain('×5');
    expect(drawer()).not.toMatch(/Plan 0|\+1/);
    snapshot.routing!.defaultScope = 'all';
    expect(drawer()).toContain('Plan 0');
    expect(drawer()).toContain('+1');
  });

  it('shows a plan without inventing an account balance', () => {
    const html = render('personal', [subscription]);
    expect(new DOMParser().parseFromString(html, 'text/html').body.textContent).toContain('68%');
    expect(html).not.toMatch(/balance|usageBudget/i);
  });
  it('shows a real zero wallet after usage', () => {
    const html = render('personal', [wallet]);
    expect(html).toContain('$0.00');
    expect(html.indexOf('Cindy balance')).toBeGreaterThan(html.indexOf('Today'));
    expect(html).not.toContain('devices.usagePlans');
  });
  it('labels the organization amount as a budget, even with a generic legacy source name', () => {
    const html = render('org', [subscription, wallet]);
    expect(html).toContain('devices.usageBudget');
    expect(html).not.toContain('Cindy balance');
    expect(render('org', [subscription])).not.toContain('devices.usageBudget');
  });
});

describe('daily ACP reference values', () => {
  it.each([
    { acpEstimate: 0.2, acpMissingPrice: true, expected: '¥0.20 · session.menu.usage.partialEstimate' },
    { acpEstimate: 0.002, acpMissingPrice: false, expected: '<¥0.01' },
    { acpEstimate: undefined, acpMissingPrice: true, expected: 'session.menu.usage.estimateUnavailable' },
    { acpEstimate: 0, acpMissingPrice: false, expected: '¥0.00' },
    { acpEstimate: 0, acpMissingPrice: true, expected: '¥0.00 · session.menu.usage.partialEstimate' },
    { acpEstimate: undefined, acpMissingPrice: undefined, expected: 'session.menu.usage.estimateUnavailable' },
  ])('shows $expected independently of the paid amount', ({ acpEstimate, acpMissingPrice, expected }) => {
    const snapshot = snapshotOf([], {
      moneySymbol: '¥',
      usage: {
        scope: 'local',
        days: ['2026-12-11'],
        daily: [{ tokens: [0, 0, 0, 0, 300000], money: [0, 0, 0], paid: 0, acpEstimate, acpMissingPrice }],
      },
    });
    const html = renderToStaticMarkup(<UsageDashboard snapshot={snapshot} />);
    const text = new DOMParser().parseFromString(html, 'text/html').body.textContent;
    expect(text).toContain('session.menu.usage.estimatedValue ' + expected + ' · session.menu.usage.actualCost ¥0.00');
  });
});

describe('widget quota countdowns', () => {
  const strings = {
    'durationShort.days': '{{d}}d',
    'durationShort.daysHours': '{{d}}d {{h}}h',
    resetsIn: 'Resets in {{duration}}',
  };
  function columns(source: Source, compact = false) {
    return renderToStaticMarkup(<UsageQuotaColumns sources={[source]} strings={strings} compact={compact} />);
  }
  it('draws the Google Gemini mark for a legacy Antigravity plugin quota source', () => {
    const legacy = { ...subscription, name: 'Antigravity', monogram: 'A' };
    expect(columns({ ...legacy, id: 'remote:computer:acp-plugin:legacy:cli' })).toContain('data-logo-kind="google"');
    const detail = { title: 'Antigravity', plan: '', rings: [], bigValue: '68', bigUnit: '%',
      bigColor: null, bigCompact: false, bigCaption: '', legend: [] };
    expect(columns({ ...legacy, id: 'remote:computer:acp-plugin:legacy:cli', name: 'Office Mac', detail }))
      .toContain('data-logo-kind="google"');
    expect(columns(legacy)).not.toContain('data-logo-kind="google"');
  });
  it('uses the reset deadline in both layouts and rounds compact durations to the largest unit', () => {
    const source = { ...subscription, when: 'old time', resetsAtMs: Date.now() + 36 * 3_600_000 + 30_000 };
    const full = columns(source);
    expect(full).toContain('>1d 12h<');
    expect(full).toContain('Resets in 1d 12h');
    expect(columns(source, true)).toContain('>1d<');
  });
  it('keeps the offline reading age and waits for a fresh reading after a reset', () => {
    const source = { ...subscription, when: 'Offline 3h', resetsAtMs: Date.now() - 60_000 };
    expect(columns({ ...source, stale: true })).toContain('Offline 3h');
    expect(columns(source)).toContain('session.menu.usage.awaitingRefresh');
  });
});

describe('old readings', () => {
  const strings = { today: 'Today', updatedHours: 'Updated {{n}}h ago' };
  function views(ageMs: number) {
    const snapshot = snapshotOf([subscription], { updatedAtMs: Date.now() - ageMs, strings });
    sync.state = { kind: 'snapshot', snapshot, deviceName: 'Studio' };
    return [renderToStaticMarkup(<DrawerUsage onOpen={() => {}} />), renderToStaticMarkup(<UsageDashboard snapshot={snapshot} />)];
  }
  it('says how old the plan readings are and dims the tubes once they are an hour old', () => {
    for (const html of views(3 * 3_600_000 + 5_000)) {
      expect(html).toContain('Updated 3h ago');
      expect(html).toContain('data-tube-opacity="0.45"');
    }
  });
  it('shows current readings without a notice', () => {
    for (const html of views(59 * 60_000)) {
      expect(html).not.toContain('h ago');
      expect(html).toContain('data-tube-opacity="1"');
    }
  });
});

describe('model shares', () => {
  function page(models: string[], modelTokens: number[]) {
    const usage: Snapshot['usage'] = { scope: 'local', days: ['2026-11-19'],
      models: models.map(name => ({ name, harness: 'codex' as const })),
      daily: [{ money: [0, 0, 0], paid: 0, tokens: [sumOf(modelTokens), 0, 0], models: modelTokens.map(() => 0), modelTokens }] };
    const html = renderToStaticMarkup(<UsageDashboard snapshot={snapshotOf([], { usage })} />);
    const body = new DOMParser().parseFromString(html, 'text/html').body;
    return { text: body.textContent ?? '', fills: Array.from(body.querySelectorAll('[data-fill]')).map(node => node.getAttribute('data-fill')) };
  }
  const sumOf = (values: number[]) => values.reduce((a, b) => a + b, 0);
  it('merges everything past the three largest models into one grey Other, in the bars too', () => {
    const { text, fills } = page(['A', 'B', 'C', 'D', 'E'], [50, 40, 30, 20, 10, 0]);
    expect(new Set(fills)).toEqual(new Set(['taskTagTeal', 'taskTagPink', 'taskTagPurple', 'taskTagGray']));
    expect(fills.filter(fill => fill === 'taskTagGray')).toHaveLength(2);
    expect(text).toContain('devices.usageOther');
    expect(text).toContain('20% · 30');
    expect(text).not.toMatch(/[DE]\d/);
  });
  it('lets a long model name wrap alongside the full model share and Token count', () => {
    const name = 'DeepSeek-V4.1-Flash-1214-oQ2h-177GB-Abliterated-MLX';
    const usage: Snapshot['usage'] = { scope: 'local', days: ['2026-11-19'],
      models: [{ name, harness: 'codex' }],
      daily: [{ money: [0, 0, 0], paid: 0, tokens: [1_000_000_000, 0, 0], models: [0, 0], modelTokens: [987_654_321, 12_345_679] }],
    };
    const html = renderToStaticMarkup(<UsageDashboard snapshot={snapshotOf([], { usage })} />);
    const spans = new DOMParser().parseFromString(html, 'text/html').body.querySelectorAll('span');
    const model = Array.from(spans).find(node => node.textContent === name);
    expect(model?.hasAttribute('data-lines')).toBe(false);
    const legend = model?.parentElement;
    expect(legend?.nextElementSibling?.textContent).toBe('99% · 987.7M');
    const styleOf = (element?: Element | null) => {
      const style = JSON.parse(element?.getAttribute('data-layout') ?? '{}');
      return Array.isArray(style) ? Object.assign({}, ...style) : style;
    };
    expect(styleOf(legend)).toMatchObject({ flex: 1, minWidth: 0 });
    expect(styleOf(model)).toMatchObject({ flexShrink: 1 });
  });

  it('lists four series as they are', () => {
    const { text, fills } = page(['A', 'B', 'C'], [50, 40, 30, 20]);
    expect(new Set(fills)).toEqual(new Set(['taskTagTeal', 'taskTagPink', 'taskTagPurple', 'taskTagGray']));
    expect(text).toContain('14% · 20');
  });
});

describe('tube liquid by surface', () => {
  function liquids(level: Source['level']) {
    const snapshot = snapshotOf([{ ...subscription, level }]);
    sync.state = { kind: 'snapshot', snapshot, deviceName: 'Studio' };
    return [<DrawerUsage onOpen={() => {}} />, <UsageDashboard snapshot={snapshot} />].map(view => {
      const rects = new DOMParser().parseFromString(renderToStaticMarkup(view), 'text/html').querySelectorAll('[data-liquid]');
      const liquid = rects[rects.length - 1]!;
      return [liquid.getAttribute('data-liquid'), liquid.getAttribute('data-liquid-opacity')];
    });
  }
  it('keeps the drawer neutral like the menu bar panel and the details page teal like the widget', () => {
    expect(liquids('normal')).toEqual([['textPrimary', '0.46'], ['quotaWidgetPlenty', '1']]);
  });
  it('shows a low level in the quota color on both', () => {
    expect(liquids('warn')).toEqual([['quotaBarWarn', '1'], ['quotaBarWarn', '1']]);
    expect(liquids('error')).toEqual([['quotaBarCrit', '1'], ['quotaBarCrit', '1']]);
  });
});

describe('opening motion', () => {
  function firstFrame(reduced: boolean | null) {
    motion.reduced = reduced;
    const snapshot = snapshotOf([subscription], { usage: { scope: 'local', days: ['2026-11-19'],
      daily: [{ money: [0, 0, 0], paid: 0, tokens: [257_000, 0, 0] }] } });
    sync.state = { kind: 'snapshot', snapshot, deviceName: 'Studio' };
    const [drawer, details] = [<DrawerUsage onOpen={() => {}} />, <UsageDashboard snapshot={snapshot} />].map(view =>
      new DOMParser().parseFromString(renderToStaticMarkup(view), 'text/html').body);
    motion.reduced = true;
    return { drawer: drawer!, details: details! };
  }
  it('starts the drawer card from an empty tube and zeroed numbers', () => {
    const { drawer, details } = firstFrame(false);
    expect(drawer.querySelector('[data-opening]')?.getAttribute('data-opening')).toBe('M0 0');
    expect(drawer.textContent).toContain('\u20070%');
    expect(drawer.textContent).toContain('\u2007\u20070K');
    expect(details.querySelector('[data-opening]')).toBeNull();
    expect(details.textContent).toContain('68%');
  });
  it('shows the final picture, still, unless Reduce Motion is known to be off', () => {
    for (const reduced of [true, null]) {
      const { drawer } = firstFrame(reduced);
      expect(drawer.querySelector('[data-opening]')).toBeNull();
      expect(drawer.textContent).toContain('68%');
      expect(drawer.textContent).toContain('257K');
    }
  });
});

describe('drawer without a reading', () => {
  it.each([
    [null, 'devices.usageWaiting'],
    [{ kind: 'update-desktop', receivedAtMs: 1 }, 'devices.usageUpdateDesktop'],
  ])('explains what brings the usage in (%o)', (state, copy) => {
    sync.state = state;
    const html = renderToStaticMarkup(<DrawerUsage onOpen={() => {}} />);
    expect(html).toContain(copy);
    expect(html).not.toContain('session.menu.usage.quotaUnavailable');
  });
});

it('includes ACP tokens and value when the desktop sends harness buckets', () => {
  const snapshot = snapshotOf([], { usage: { scope: 'local', days: ['2026-12-02'], daily: [
    { money: [1, 0, 0], paid: 1, tokens: [100, 0, 0, 0, 400], acpEstimate: 2 },
  ] } });
  const html = renderToStaticMarkup(<UsageDashboard snapshot={snapshot} />);
  expect(html).toContain('$3.00');
  expect(html).toContain('models.pluginEngines.genericName');
  expect(html).toContain('data-fill="taskTagPurple"');
});
