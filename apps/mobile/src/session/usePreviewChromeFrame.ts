import { Platform } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { floatingTopRow } from '@/platform/windowGeometry';
import { spacing } from '@/theme/tokens';
import { HTML_BROWSER_CONTROL_SIZE } from './HtmlBrowserChrome.types';

export function usePreviewChromeFrame() {
  const window = useAdaptiveWindow();
  const insets = useSafeAreaInsets();
  const bottomRight = insets.right + spacing.md;
  const clearCorners = Platform.OS === 'ios' && window.regularWidth && window.regularHeight
    && !window.windowControls && insets.top === 0 && insets.left === 0 && insets.right === 0;
  const row = clearCorners
    ? { top: spacing.xxl, left: spacing.xxl, right: spacing.xxl, sharedStatusRow: false }
    : Platform.OS === 'ios'
      ? floatingTopRow({ ...window, insets }, HTML_BROWSER_CONTROL_SIZE)
      : { top: insets.top, left: insets.left + spacing.md, right: bottomRight, sharedStatusRow: false };
  const contentTop = Math.max(insets.top, row.top + HTML_BROWSER_CONTROL_SIZE + spacing.xs);
  const compactDocumentRow = clearCorners || row.sharedStatusRow || (Platform.OS === 'ios' && window.barEdge !== 'none');
  const documentHeaderHeight = compactDocumentRow ? HTML_BROWSER_CONTROL_SIZE : 64;
  const documentContentTop = compactDocumentRow ? contentTop : row.top + documentHeaderHeight;
  return { ...row, bottom: insets.bottom, bottomRight, contentTop, documentHeaderHeight, documentContentTop };
}
