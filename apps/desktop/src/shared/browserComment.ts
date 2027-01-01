export const BROWSER_COMMENT_ENTER_MODE_CHANNEL = 'browser-comment:enter-mode';
export const BROWSER_COMMENT_EXIT_MODE_CHANNEL = 'browser-comment:exit-mode';
export const BROWSER_COMMENT_CANCEL_PENDING_CHANNEL = 'browser-comment:cancel-pending';
export const BROWSER_COMMENT_PREPARE_SCREENSHOT_CHANNEL = 'browser-comment:prepare-screenshot';
export const BROWSER_COMMENT_COMMIT_PENDING_CHANNEL = 'browser-comment:commit-pending';
export const BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL = 'browser-comment:design-preview';
export const BROWSER_COMMENT_DESIGN_RESET_CHANNEL = 'browser-comment:design-reset';

export const BROWSER_COMMENT_COMMAND_RESULT_CHANNEL = 'browser-comment:command-result';
export const BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL = 'browser-comment:element-selected';
export const BROWSER_COMMENT_MODE_EXITED_CHANNEL = 'browser-comment:mode-exited';

export type BrowserCommentCommandChannel =
  | typeof BROWSER_COMMENT_ENTER_MODE_CHANNEL
  | typeof BROWSER_COMMENT_EXIT_MODE_CHANNEL
  | typeof BROWSER_COMMENT_CANCEL_PENDING_CHANNEL
  | typeof BROWSER_COMMENT_PREPARE_SCREENSHOT_CHANNEL
  | typeof BROWSER_COMMENT_COMMIT_PENDING_CHANNEL;

export interface BrowserCommentCommandEnvelope<T = unknown> {
  requestId: string;
  payload?: T;
}

export interface BrowserCommentCommandResult {
  requestId: string;
  command: BrowserCommentCommandChannel;
  ok: boolean;
}

export interface BrowserCommentEnterModePayload {
  markerNumber: number;
}

export interface BrowserCommentCommitPendingPayload {
  nextMarkerNumber: number;
}

export interface BrowserCommentPrepareScreenshotPayload {
  markerNumber?: number;
  validMarkerNumbers: number[];
}

export type BrowserCommentKind = 'element' | 'region' | 'text';

export const BROWSER_COMMENT_DESIGN_PROPS = [
  'color',
  'background-color',
  'font-size',
  'font-weight',
  'padding',
  'border-radius',
] as const;
export type BrowserCommentDesignProp = (typeof BROWSER_COMMENT_DESIGN_PROPS)[number];

export interface BrowserCommentDesignBaseline {
  styles: Record<string, string>;
  editableText: string | null;
  provenance: Record<string, string>;
}

export interface BrowserCommentDesignPreviewPayload {
  styles: Record<string, string>;
  text: string | null;
}

export interface BrowserCommentStyleChange {
  property: string;
  previousValue: string;
  value: string;
}

export interface BrowserCommentTargetInfo {
  kind: BrowserCommentKind;
  point: { x: number; y: number };
  viewport: { width: number; height: number };
  region: { x: number; y: number; width: number; height: number } | null;
  selectedText: string | null;
  immediate: boolean;
  targetTag: string | null;
  targetLabel: string | null;
  targetRole: string | null;
  targetSelector: string | null;
  targetPath: string | null;
  nearbyText: string | null;
  themeVariant: 'light' | 'dark' | null;
  designBaseline: BrowserCommentDesignBaseline | null;
  markerNumber: number;
}
