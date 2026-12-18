import { Platform } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { floatingTopRow, windowDivision } from '@/platform/windowGeometry';
import { spacing } from '@/theme/tokens';
import { HTML_BROWSER_CONTROL_SIZE } from './HtmlBrowserChrome.types';

const MIN_HTML_BROWSER_WIDTH = 4 * HTML_BROWSER_CONTROL_SIZE + 3 * spacing.sm + 2 * spacing.md;

export function usePreviewChromeFrame(fileHtml = false) {
  const window = useAdaptiveWindow();
  const insets = useSafeAreaInsets();
  const split = fileHtml && Platform.OS === 'android' ? windowDivision({ ...window, insets }) : null;
  const largerPane = split?.axis === 'vertical'
    ? (split.first.width >= split.second.width ? split.first : split.second) : null;
  const fileHtmlPane = largerPane && largerPane.width >= MIN_HTML_BROWSER_WIDTH
    ? { marginLeft: largerPane.x, marginRight: window.width - largerPane.x - largerPane.width }
    : undefined;
  const bottomRight = (fileHtmlPane ? 0 : insets.right) + spacing.md;
  const row = Platform.OS === 'ios'
    ? floatingTopRow({ ...window, insets }, HTML_BROWSER_CONTROL_SIZE)
    : { top: insets.top, left: (fileHtmlPane ? 0 : insets.left) + spacing.md, right: bottomRight, sharedStatusRow: false };
  const contentTop = Math.max(insets.top, row.top + HTML_BROWSER_CONTROL_SIZE + spacing.xs);
  const compactDocumentRow = row.sharedStatusRow || (Platform.OS === 'ios' && window.barEdge !== 'none');
  const documentHeaderHeight = compactDocumentRow ? HTML_BROWSER_CONTROL_SIZE : 64;
  const documentContentTop = compactDocumentRow ? contentTop : row.top + documentHeaderHeight;
  return { ...row, bottom: insets.bottom, bottomRight, contentTop, documentHeaderHeight, documentContentTop, fileHtmlPane };
}
