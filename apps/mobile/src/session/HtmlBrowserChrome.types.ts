export interface FilePreviewChromeProps {
  title: string;
  path: string;
  meta?: string;
  top: number;
  bottom: number;
  left: number;
  right: number;
  bottomRight?: number;
  standalone?: boolean;
  source?: boolean;
  busy: boolean;
  pending?: boolean;
  notice?: string | null;
  onCancelNotice?: () => void;
  onClose(): void;
  onShare(): void;
  onSave?(): void;
  onCopyPath(): void;
  onAddToTask(): void;
  onToggleSource?: () => void;
  onReadingOptions?: () => void;
  onMenuOpenChange?: (open: boolean, source?: 'rail') => void;
}

export interface HtmlBrowserChromeProps extends FilePreviewChromeProps {
  document?: false;
  address: string;
  website?: boolean;
  onNavigate(address: string): boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  source: boolean;
  loading: boolean;
  onBack(): void;
  onForward(): void;
  onReload(): void;
  onToggleSource(): void;
}

export interface DocumentPreviewChromeProps extends FilePreviewChromeProps {
  document: true;
}

export const HTML_BROWSER_CONTROL_SIZE = 44;
