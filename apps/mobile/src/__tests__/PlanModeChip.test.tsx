// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PlanModeChip, type PlanModeChipProps } from '@/session/PlanModeChip';
import { iconSize, spacing } from '@/theme/tokens';

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const flatten = (style: unknown): Record<string, unknown> => Array.isArray(style)
    ? Object.assign({}, ...style.map(flatten))
    : style && typeof style === 'object' ? style as Record<string, unknown> : {};
  const resolve = (value: unknown) => typeof value === 'function' ? value({ pressed: false }) : value;
  type Render = (state: { pressed: boolean }) => ReactNode;
  type Props = { children?: ReactNode | Render; onPress?: () => void; disabled?: boolean; testID?: string; style?: unknown; hitSlop?: unknown };
  const content = (children: Props['children']) => typeof children === 'function' ? children({ pressed: false }) : children;
  const common = ({ onPress, disabled, testID, style, hitSlop }: Props) => ({
    'data-testid': testID, 'data-style': JSON.stringify(flatten(resolve(style))), 'data-hit-slop': JSON.stringify(hitSlop ?? null),
    onClick: onPress, disabled,
  });
  return {
    View: (props: Props) => createElement('div', common(props), content(props.children)),
    Text: (props: Props) => createElement('span', common(props), content(props.children)),
    Pressable: (props: Props) => createElement('div', {
      ...common(props), role: 'button', onClick: (event: MouseEvent) => { event.stopPropagation(); props.onPress?.(); },
    }, content(props.children)),
    StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 },
  };
});
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text }));
vi.mock('lucide-react-native', async () => {
  const { createElement } = await import('react');
  return {
    X: ({ size }: { size?: number }) => createElement('svg', { 'data-icon': 'x', 'data-size': size }),
    ListTodo: () => createElement('svg', { 'data-icon': 'list-todo' }),
  };
});
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) => make(tokens.lightColors) };
});

let root: Root;
let host: HTMLDivElement;
const onExit = vi.fn();
const onPress = vi.fn();
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  host = document.createElement('div'); root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));
async function show(props: Partial<PlanModeChipProps> = {}) {
  await act(async () => root.render(<PlanModeChip onExit={onExit} testID="chip" {...props} />));
}

type Style = Record<string, unknown>;
type Slop = { top?: number; right?: number; bottom?: number; left?: number };
const styleOf = (element: Element): Style => JSON.parse(element.getAttribute('data-style') ?? '{}');
const slopOf = (element: Element): Slop => {
  const slop = JSON.parse(element.getAttribute('data-hit-slop') ?? 'null');
  return typeof slop === 'number' ? { top: slop, right: slop, bottom: slop, left: slop } : slop ?? {};
};
const px = (value: unknown) => typeof value === 'number' ? value : 0;
const exit = () => host.querySelector('[data-testid="chip.exit"]')!;
const chip = () => host.querySelector('[data-testid="chip"]')!;
const open = () => host.querySelector('[data-testid="chip.open"]')!;

it.each([false, true])('gives the exit a 28 pt box with 16 pt of horizontal hit slop (chip has its own press: %s)', async (withPress) => {
  await show(withPress ? { onPress } : {});
  const style = styleOf(exit());
  expect.soft(style.width).toBeGreaterThanOrEqual(28);
  expect.soft(style.height).toBeGreaterThanOrEqual(28);
  const slop = slopOf(exit());
  expect(px(slop.left) + px(slop.right)).toBeGreaterThanOrEqual(16);
});

it('declares a 44 x 34 hit span that fits the 34 pt row, and neither the chip nor the row clips it', async () => {
  await show({ onPress });
  const style = styleOf(exit());
  const slop = slopOf(exit());
  const chipStyle = styleOf(chip());
  const rowStyle = styleOf(open());
  expect.soft(px(style.width) + px(slop.left) + px(slop.right)).toBe(44);
  const span = px(style.height) + px(slop.top) + px(slop.bottom);
  expect.soft(span).toBe(34);
  expect(px(rowStyle.height)).toBeGreaterThanOrEqual(span);
  expect(chipStyle.overflow ?? 'visible').toBe('visible');
  expect(rowStyle.overflow ?? 'visible').toBe('visible');
});

it('keeps the chip press outside the exit and the exit press inside it', async () => {
  await show({ onPress });
  await act(async () => (chip().firstElementChild as HTMLElement).click());
  expect(onPress).toHaveBeenCalledOnce(); expect(onExit).not.toHaveBeenCalled();
  await act(async () => (exit() as HTMLElement).click());
  expect(onExit).toHaveBeenCalledOnce(); expect(onPress).toHaveBeenCalledOnce();
});

it('keeps the icon, the label and the chip width where they were', async () => {
  await show({ onPress });
  const style = styleOf(exit());
  const chipStyle = styleOf(chip());
  expect(Number(exit().querySelector('[data-icon="x"]')?.getAttribute('data-size'))).toBe(iconSize.sm);
  expect(style).toMatchObject({ alignItems: 'center', justifyContent: 'center' });
  expect(chipStyle).toMatchObject({ alignItems: 'center', paddingLeft: spacing.md, paddingRight: spacing.sm, gap: spacing.xs, height: 28 });
  expect(Object.keys(styleOf(chip().firstElementChild!)).filter(key => key.startsWith('margin'))).toEqual([]);
  const horizontal = style.marginHorizontal ?? style.margin ?? 0;
  const leading = px(style.marginLeft ?? horizontal);
  const trailing = px(style.marginRight ?? horizontal);
  const boxWidth = px(style.width) || iconSize.sm;
  expect(leading + boxWidth + trailing).toBe(iconSize.sm);
  expect(trailing + boxWidth / 2).toBe(iconSize.sm / 2);
});
