import { useContext } from 'react';
import { Platform, StyleSheet } from 'react-native';
import { GeometryContext } from '@/platform/geometryContext';
import { windowDivision, type WindowGeometry } from '@/platform/windowGeometry';
import { spacing } from '@/theme/tokens';

type HorizontalInsets = Pick<WindowGeometry['insets'], 'left' | 'right'>;
const PREVIEW_HEADER_TOUCH_WIDTH = 48;

export function useRawPayloadHingeInsets(
  active: boolean,
  insets: WindowGeometry['insets'],
  headerInsets: HorizontalInsets,
): { body: HorizontalInsets; header?: HorizontalInsets } | null {
  const window = useContext(GeometryContext);
  if (!active || Platform.OS !== 'android' || !window) return null;
  const split = windowDivision({ ...window, insets });
  if (split?.axis !== 'vertical') return null;

  const { first, second } = split;
  const pane = first.width > second.width ? first : second;
  const body = {
    left: Math.max(0, pane.x - insets.left),
    right: Math.max(0, window.width - insets.right - pane.x - pane.width),
  };

  const controlWidth = PREVIEW_HEADER_TOUCH_WIDTH + StyleSheet.hairlineWidth * 2;
  const hingeStart = first.x + first.width;
  const hingeEnd = second.x;
  const overlapsHinge = (left: number, right: number) => left < hingeEnd && right > hingeStart;
  const rightEdge = window.width - headerInsets.right;
  const headerCrossesHinge = overlapsHinge(headerInsets.left, headerInsets.left + controlWidth)
    || overlapsHinge(rightEdge - controlWidth, rightEdge);
  const headerFits = pane.width >= controlWidth * 2 + spacing.md * 2 + spacing.sm * 2;
  return { body, header: headerCrossesHinge && headerFits ? body : undefined };
}
