export const REMOTE_WEB_PAGE_OPEN = 'device-link:web-page:open';

export interface RemoteWebPageTarget {
  deviceId: string;
  sessionId: string;
  url: string;
  pluginPreview?: true;
}

export interface RemoteWebPage {
  url: string;
  pageUrl: string;
}
