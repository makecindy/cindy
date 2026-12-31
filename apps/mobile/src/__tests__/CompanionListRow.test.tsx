import { createElement, type ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const reading = vi.hoisted(() => ({ multiplier: 1 }));
vi.mock('react-native-reanimated', async () => (await import('./homeRowFixture')).rowReanimatedModule(({ testID }: any) => <i data-testid={testID} />));
vi.mock('@/platform/gestureHandler', async () => (await import('./homeRowFixture')).rowGestureModule);
vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
  StyleSheet: {
    create: <T,>(styles: T) => styles,
    hairlineWidth: 0.5,
  },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }),
}));
vi.mock('@/components/AppText', () => ({ Text: 'Text' }));
vi.mock('@/components/MobilePrimitives', () => ({ StatusDot: 'StatusDot' }));
vi.mock('@/device-link/MobileDeviceIcon', () => ({ LinkedMobileDeviceIcon: 'LinkedMobileDeviceIcon' }));
vi.mock('lucide-react-native', () => ({ MonitorOff: 'MonitorOff', Pin: 'Pin' }));
vi.mock('@/theme', async () => {
  const tokens = await import('../theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: <T,>(factory: (colors: typeof tokens.lightColors) => T) => factory(tokens.lightColors),
  };
});
vi.mock('@/theme/useReadingStyles', async () => {
  const tokens = await import('../theme/tokens');
  const { readingLayout } = await import('../theme/readingLayout');
  return {
    useReadingThemedStyles: <T,>(factory: (colors: typeof tokens.lightColors, reading: ReturnType<typeof readingLayout>) => T) =>
      factory(tokens.lightColors, readingLayout(reading.multiplier)),
  };
});
vi.mock('@/utils/useMinuteNow', () => ({ useMinuteNow: () => 0 }));
vi.mock('@/theme/wallpaper', () => ({ useWallpaper: () => undefined }));
vi.mock('@/theme/useWallpaperReadingSurface', () => ({ useWallpaperReadingSurface: () => undefined }));
vi.mock('../session/sessionList', () => ({ formatRemoteSessionSidebarTime: () => '10 小时' }));
vi.mock('../session/SessionRightSpinner', () => ({ SessionRightSpinner: 'SessionRightSpinner' }));

import { CompanionListRow, COMPANION_TRAILING_ACTION_STYLE } from '../session/CompanionListRow';
import { TouchShield } from '../session/HomeReadingRow';
import { isHomeProjectMachineLabelVisible } from '../session/HomeProjectMachineLabel';
import { iconSize, READING_SCALE_VALUES, spacing } from '../theme/tokens';

type NodeLike = ReactElement<Record<string, any>>;

function flattenStyle(style: unknown): Record<string, unknown> {
  if (!style) return {};
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.map(flattenStyle));
  }
  return typeof style === 'object' ? (style as Record<string, unknown>) : {};
}

function collectByType(node: unknown, type: unknown, out: NodeLike[] = []): NodeLike[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectByType(child, type, out);
    return out;
  }
  const el = node as NodeLike;
  if (el.type === type) out.push(el);
  if (el.props?.children !== undefined) collectByType(el.props.children, type, out);
  return out;
}

function renderTitleRow(props: { titleBadge?: ReactElement; device?: string }) {
  const tree = CompanionListRow({
    avatar: createElement('Avatar'),
    title: 'Cindy',
    titleBadge: props.titleBadge,
    device: props.device,
    trailing: { kind: 'time', timestamp: Date.UTC(2026, 11, 6, 8, 0, 0) },
    preview: 'Preview text',
    accessibilityLabel: 'Cindy',
    onPress: () => {},
  }) as NodeLike;
  const views = collectByType(tree, 'View');
  const titleRow = views.find((view) => flattenStyle(view.props.style).flexDirection === 'row');
  if (!titleRow) throw new Error('Expected titleRow View');
  return titleRow;
}

describe('CompanionListRow title flex sizing', () => {
  it('fills remaining width on title when neither badge nor device suffix is present', () => {
    const titleRow = renderTitleRow({});
    const texts = collectByType(titleRow, 'Text');
    const titleStyle = flattenStyle(texts[0]!.props.style);
    expect(titleStyle.flex).toBe(1);
    expect(titleStyle.minWidth).toBe(0);

    const children = (titleRow.props.children as unknown[]).filter(Boolean) as NodeLike[];
    const gapView = children[1]!;
    expect(flattenStyle(gapView.props.style)).toEqual({ width: spacing.sm });
  });

  it('keeps title intrinsic and expands device suffix when device is present', () => {
    const titleRow = renderTitleRow({ device: 'Mac mini' });
    const texts = collectByType(titleRow, 'Text');
    const titleStyle = flattenStyle(texts[0]!.props.style);
    const deviceStyle = flattenStyle(texts[1]!.props.style);

    expect(titleStyle.flex).toBeUndefined();
    expect(titleStyle.flexShrink).toBe(1);
    expect(deviceStyle.flexGrow).toBe(1);
    expect(deviceStyle.flexShrink).toBe(3);
    expect(deviceStyle.minWidth).toBe(0);

    const children = (titleRow.props.children as unknown[]).filter(Boolean) as NodeLike[];
    const gapView = children[2]!;
    expect(flattenStyle(gapView.props.style)).toEqual({ width: spacing.sm });
  });

  it('keeps title intrinsic and uses flexGrow spacer when only titleBadge is present', () => {
    const titleRow = renderTitleRow({ titleBadge: createElement('Badge') });
    const texts = collectByType(titleRow, 'Text');
    const titleStyle = flattenStyle(texts[0]!.props.style);

    expect(titleStyle.flex).toBeUndefined();
    expect(titleStyle.flexShrink).toBe(1);

    const children = (titleRow.props.children as unknown[]).filter(Boolean) as NodeLike[];
    const spacerView = children[2]!;
    expect(flattenStyle(spacerView.props.style)).toEqual({ flexGrow: 1, minWidth: spacing.sm });
  });

  it('places the pin icon before the title and keeps the right rail aligned when trailingAction is present', () => {
    const plainTree = CompanionListRow({
      avatar: createElement('Avatar'),
      title: 'Cindy Group',
      pinned: true,
      trailing: { kind: 'time', timestamp: Date.UTC(2026, 11, 6, 8, 0, 0) },
      preview: 'Preview text',
      accessibilityLabel: 'Cindy Group',
      onPress: () => {},
    }) as NodeLike;
    const actionTree = CompanionListRow({
      avatar: createElement('Avatar'),
      title: 'Cindy',
      pinned: true,
      trailing: { kind: 'time', timestamp: Date.UTC(2026, 11, 6, 8, 0, 0) },
      trailingAction: createElement('Pressable', { style: COMPANION_TRAILING_ACTION_STYLE }),
      preview: 'Preview text',
      accessibilityLabel: 'Cindy',
      onPress: () => {},
    }) as NodeLike;

    const extractRows = (tree: NodeLike) => {
      const views = collectByType(tree, 'View');
      const body = views.find((view) => flattenStyle(view.props.style).paddingRight === spacing.lg);
      const rowViews = views.filter((view) => flattenStyle(view.props.style).flexDirection === 'row');
      return { body, titleRow: rowViews[0]!, previewRow: rowViews[1]! };
    };

    const plain = extractRows(plainTree);
    const withAction = extractRows(actionTree);

    expect(plain.body).toBeDefined();
    expect(withAction.body).toBeDefined();
    expect(flattenStyle(withAction.body!.props.style).paddingRight).toBe(spacing.lg);

    const titleChildren = (withAction.titleRow.props.children as unknown[]).filter(Boolean) as NodeLike[];
    expect(titleChildren[0]!.type).toBe('Pin');
    expect(titleChildren[0]!.props.testID).toBe('companion.row.pinned');
    expect(titleChildren[0]!.props.size).toBe(iconSize.sm);
    expect(titleChildren[1]!.type).toBe('Text');
    expect(collectByType(withAction.previewRow, 'Pin')).toHaveLength(0);

    expect(flattenStyle(plain.previewRow.props.style).paddingRight).toBeUndefined();
    expect(flattenStyle(withAction.previewRow.props.style).paddingRight).toBe(iconSize.sm + spacing.xs);

    const slot = (actionTree.props.children as NodeLike[]).find((view) => flattenStyle(view?.props.style).position === 'absolute');
    expect(slot).toBeDefined();
    expect(flattenStyle(slot!.props.style)).toMatchObject({ position: 'absolute', right: 0, bottom: 0, width: 44, height: 44 });
  });
});

describe('isHomeProjectMachineLabelVisible', () => {
  it('matches HomeProjectMachineLabel render visibility', () => {
    expect(isHomeProjectMachineLabelVisible(undefined)).toBe(false);
    expect(isHomeProjectMachineLabelVisible({ deviceId: 'mac', displayLabel: 'Mac', hideLabel: true, disconnected: false })).toBe(false);
    expect(isHomeProjectMachineLabelVisible({ deviceId: 'mac', displayLabel: 'Mac', hideLabel: true, disconnected: true })).toBe(true);
    expect(isHomeProjectMachineLabelVisible({ deviceId: 'mac', displayLabel: 'Mac', hideLabel: false, disconnected: false })).toBe(true);
  });
});

describe('CompanionListRow at every reading size', () => {
  afterEach(() => { reading.multiplier = 1; });

  it.each(Object.entries(READING_SCALE_VALUES))('keeps the trailing action centered on the preview line at %s', (_scale, multiplier) => {
    reading.multiplier = multiplier;
    const tree = CompanionListRow({
      avatar: createElement('Avatar'),
      title: 'Cindy',
      trailing: { kind: 'time', timestamp: Date.UTC(2026, 11, 6, 8, 0, 0) },
      trailingAction: createElement('Pressable', { style: COMPANION_TRAILING_ACTION_STYLE }),
      preview: 'Preview text',
      accessibilityLabel: 'Cindy',
      onPress: () => {},
    }) as NodeLike;
    const styles = [tree, ...collectByType(tree, 'View'), ...collectByType(tree, TouchShield)].map(node => flattenStyle(node.props.style));
    const row = styles.find(style => style.position === 'relative')!;
    const slot = styles.find(style => style.position === 'absolute' && style.width === COMPANION_TRAILING_ACTION_STYLE.width)!;
    const preview = styles.find(style => style.paddingRight === iconSize.sm + spacing.xs && style.flexDirection === 'row')!;
    const title = styles.find(style => style.flexDirection === 'row' && style.gap === spacing.xs && typeof style.height === 'number')!;
    const previewCenter = ((row.height as number) - (title.height as number) - (preview.height as number)) / 2
      + (preview.height as number) / 2;
    const iconCenter = (slot.bottom as number) + COMPANION_TRAILING_ACTION_STYLE.paddingBottom + iconSize.sm / 2;
    expect(iconCenter).toBeCloseTo(previewCenter);
    if (multiplier === 1) expect(slot.bottom).toBe(0);
  });
});
