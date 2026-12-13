export type BrowserControlAction =
  | 'recipeCommand'
  | 'doctor'
  | 'status'
  | 'start'
  | 'stop'
  | 'profiles'
  | 'tabs'
  | 'open'
  | 'focus'
  | 'close'
  | 'snapshot'
  | 'screenshot'
  | 'navigate'
  | 'console'
  | 'pdf'
  | 'upload'
  | 'dialog'
  | 'act'
  | 'requests'
  | 'responseBody';

export type BrowserActKind =
  | 'click'
  | 'clickCoords'
  | 'type'
  | 'press'
  | 'hover'
  | 'drag'
  | 'scroll'
  | 'select'
  | 'fill'
  | 'resize'
  | 'wait'
  | 'evaluate'
  | 'saveResource'
  | 'close';

export type BrowserControlTarget = 'sandbox' | 'host' | 'node';
export type BrowserSnapshotFormat = 'aria' | 'ai';
export type BrowserSnapshotMode = 'efficient';
export type BrowserSnapshotRefs = 'role' | 'aria';
export type BrowserImageType = 'png' | 'jpeg';

export interface BrowserElementQuery {
  css?: string;
  role?: string;
  name?: string;
  text?: string;
  label?: string;
  placeholder?: string;
  testId?: string;
  exact?: boolean;
  index?: number;
}

export interface BrowserActRequest {
  kind: BrowserActKind;
  targetId?: string;
  ref?: string;
  query?: BrowserElementQuery;
  doubleClick?: boolean;
  button?: string;
  modifiers?: string[];
  x?: number;
  y?: number;
  text?: string;
  submit?: boolean;
  slowly?: boolean;
  key?: string;
  delayMs?: number;
  startRef?: string;
  endRef?: string;
  values?: string[];
  fields?: Array<Record<string, unknown>>;
  width?: number;
  height?: number;
  timeMs?: number;
  direction?: 'up' | 'down' | 'left' | 'right';
  pixels?: number;
  deltaX?: number;
  deltaY?: number;
  selector?: string;
  url?: string;
  loadState?: string;
  textGone?: string;
  timeoutMs?: number;
  fn?: string;
  domRead?: import('./dom-read.js').BrowserDomRead;
}

export interface BrowserControlRequest {
  action: BrowserControlAction;
  recipeCommand?: { method: string; sessionId?: string; params?: Record<string, unknown> };
  proxyServer?: string;
  proxyAllowedHostnames?: string[];
  target?: BrowserControlTarget;
  node?: string;
  profile?: string;
  targetUrl?: string;
  url?: string;
  background?: boolean;
  targetId?: string;
  label?: string;
  limit?: number;
  maxChars?: number;
  mode?: BrowserSnapshotMode;
  snapshotFormat?: BrowserSnapshotFormat;
  refs?: BrowserSnapshotRefs;
  interactive?: boolean;
  compact?: boolean;
  depth?: number;
  selector?: string;
  frame?: string;
  labels?: boolean;
  urls?: boolean;
  fullPage?: boolean;
  ref?: string;
  element?: string;
  type?: BrowserImageType;
  level?: string;
  paths?: string[];
  inputRef?: string;
  query?: BrowserElementQuery;
  timeoutMs?: number;
  dialogId?: string;
  accept?: boolean;
  promptText?: string;
  filter?: string;
  clear?: boolean;
  request?: BrowserActRequest;
}

export interface BrowserControlResult {
  ok: boolean;
  action: BrowserControlAction;
  status?: number;
  data?: unknown;
  errorCode?: BrowserControlErrorCode;
  message?: string;
}

export type BrowserControlErrorCode =
  | 'BROWSER_RUNTIME_NOT_CONFIGURED'
  | 'BROWSER_RUNTIME_UNAVAILABLE'
  | 'BROWSER_RUNTIME_INVALID_REQUEST'
  | 'BROWSER_RUNTIME_ACTION_FAILED';

export interface BrowserControlCallOptions {
  assertBeforeStart?: () => void;
}

export interface BrowserControlRuntime {
  call(
    request: BrowserControlRequest,
    options?: BrowserControlCallOptions,
  ): Promise<BrowserControlResult>;
  dispose?(): void;
}

export interface BrowserControlRuntimeFactoryOptions {
  runtime?: BrowserControlRuntime;
}
