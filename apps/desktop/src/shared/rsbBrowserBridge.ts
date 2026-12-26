export const RSB_BROWSER_BRIDGE_REPORT_CHANNEL = 'rsb-browser-bridge:report';
export const RSB_FILE_PREVIEW_OPENER_CHANNEL = 'rsb-browser-bridge:report-file-preview-opener';
export const RSB_BROWSER_BRIDGE_RELEASE_CHANNEL = 'rsb-browser-bridge:release';
export const RSB_BROWSER_BRIDGE_SNAPSHOT_CHANNEL = 'rsb-browser-bridge:snapshot';

export const RSB_BROWSER_BRIDGE_CAPTURE_SCREENSHOT_CHANNEL =
  'rsb-browser-bridge:capture-screenshot';

export const RSB_BROWSER_BRIDGE_CAPTURE_SCREENSHOT_DATA_CHANNEL =
  'rsb-browser-bridge:capture-screenshot-data';

export const RSB_BROWSER_BRIDGE_PIN_CHANNEL = 'rsb-browser-bridge:pin';
export const RSB_BROWSER_BRIDGE_UNPIN_CHANNEL = 'rsb-browser-bridge:unpin';

export const RSB_BROWSER_BRIDGE_SET_FOREGROUND_CHANNEL = 'rsb-browser-bridge:set-foreground';

export const RSB_BROWSER_BRIDGE_FORCE_KILL_CHANNEL = 'rsb-browser-bridge:force-kill';

export const RSB_BROWSER_BRIDGE_RESOURCE_EVENT_CHANNEL = 'rsb-browser-bridge:resource-event';

export const RSB_BROWSER_BRIDGE_TAB_OP_REQUEST_CHANNEL = 'rsb-browser-bridge:tab-op-request';
export const RSB_BROWSER_BRIDGE_TAB_OP_RESULT_CHANNEL = 'rsb-browser-bridge:tab-op-result';

export type RsbBrowserBridgeTabOp =
  | {
      op: 'probe';
    }
  | {
      op: 'list';
      sessionId: string;
    }
  | {
      op: 'open';
      sessionId: string;
      url?: string;
    }
  | { op: 'focus'; sessionId: string; tabId: string }
  | { op: 'close'; sessionId: string; tabId: string }
  | {
      op: 'ensure';
      sessionId: string;
      tabId?: string;
    };

export interface RsbBrowserLogicalTab {
  tabId: string;
  url: string;
  title: string;
}

const SAFE_LOGICAL_BROWSER_URL_PROTOCOLS = new Set(['http:', 'https:', 'file:', 'about:']);

export function sanitizeLogicalBrowserUrl(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '') return '';
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return '';
  }
  if (!SAFE_LOGICAL_BROWSER_URL_PROTOCOLS.has(parsed.protocol)) return '';
  if (parsed.username !== '' || parsed.password !== '') {
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  }
  return raw;
}

export function sanitizeLogicalBrowserTab(tabId: string, state: unknown): RsbBrowserLogicalTab {
  const obj = state && typeof state === 'object' ? (state as Record<string, unknown>) : null;
  const url = sanitizeLogicalBrowserUrl(obj?.url);
  const title = typeof obj?.title === 'string' ? obj.title : '';
  return { tabId, url, title };
}

export type RsbBrowserBridgeTabOpRequest = { reqId: string } & RsbBrowserBridgeTabOp;

export type RsbBrowserBridgeTabOpResult =
  | { reqId: string; ok: true; tabId?: string; tabs?: RsbBrowserLogicalTab[] }
  | { reqId: string; ok: false; error: string };

export interface RsbBrowserBridgeReportPayload {
  sessionId: string;
  tabId: string;
  webContentsId: number;
}

export interface RsbFilePreviewReportPayload extends RsbBrowserBridgeReportPayload {
  visible: boolean;
}

export type BrowserReleaseReason = 'explicit-close' | 'lru' | 'watchdog' | 'host-transition' | 'guest-destroyed' | 'guest-replaced' | 'reconcile';
export interface RsbBrowserBridgeReleasePayload {
  reason?: BrowserReleaseReason;
  tabId: string;
  webContentsId?: number;
}

export interface RsbBrowserBridgeCaptureScreenshotPayload {
  tabId: string;
}

export interface RsbBrowserBridgeCaptureScreenshotDataResult {
  ok: true;
  data: Uint8Array;
}

export interface RsbBrowserBridgeSnapshotPayload {
  liveTabIds: string[];
}

export interface RsbBrowserBridgePinPayload {
  tabId: string;
}

export interface RsbBrowserBridgeSetForegroundPayload {
  tabId: string | null;
}

export interface RsbBrowserBridgeForceKillPayload {
  tabId: string;
  webContentsId?: number;
}

export type RsbBrowserBridgeResourceEvent =
  | { tabId: string; kind: 'evict-request'; webContentsId?: number }
  | { tabId: string; kind: 'kill-notice'; cause: 'memory' | 'cpu'; webContentsId?: number }
  | { tabId: string; kind: 'cpu-alert'; cpuPercent: number; webContentsId?: number }
  | { tabId: string; kind: 'retention-pressure' | 'retention-revoked'; webContentsId: number };

export const RSB_BROWSER_BRIDGE_RETENTION_CHANNEL = 'rsb-browser-bridge:retention';
export interface BrowserRetentionRequest {
  sessionId: string;
  tabId: string;
  webContentsId: number;
  retained?: boolean;
  generation?: number;
}
export interface BrowserRetentionResult {
  webContentsId: number;
  retained: boolean;
  generation: number;
}
