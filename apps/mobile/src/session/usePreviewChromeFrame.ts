import { Platform } from 'react-native';
import { useTopRowWindow } from '@/platform/useTopRowWindow';
import { floatingTopRow } from '@/platform/windowGeometry';
import { spacing } from '@/theme/tokens';
import { HTML_BROWSER_CONTROL_SIZE } from './HtmlBrowserChrome.types';

export function usePreviewChromeFrame() {
  const window = useTopRowWindow();
  const { insets } = window;
  const row = Platform.OS === 'ios'
    ? floatingTopRow(window, HTML_BROWSER_CONTROL_SIZE)
    : { top: insets.top, left: insets.left + spacing.md, right: insets.right + spacing.md, sharedStatusRow: false };
  const contentTop = Math.max(insets.top, row.top + HTML_BROWSER_CONTROL_SIZE + spacing.xs);
  const compactDocumentRow = row.sharedStatusRow || (Platform.OS === 'ios' && window.barEdge !== 'none');
  const documentHeaderHeight = compactDocumentRow ? HTML_BROWSER_CONTROL_SIZE : 64;
  const documentContentTop = compactDocumentRow ? contentTop : row.top + documentHeaderHeight;
  return { ...row, bottom: insets.bottom, contentTop, documentHeaderHeight, documentContentTop };
}
