import type { BrowserControlRuntime } from '@cindy/browser-control-runtime';

const FOCUS_ATTEMPTS = 10;
const FOCUS_RETRY_MS = 150;

type RuntimeCall = Pick<BrowserControlRuntime, 'call'>;

type TabEntry = {
  targetId?: string;
  suggestedTargetId?: string;
  type?: string;
  url?: string;
};

const NON_PAGE_URL_PREFIXES = [
  'chrome-extension://',
  'chrome://',
  'chrome-untrusted://',
  'devtools://',
  'edge://',
  'brave://',
  'vivaldi://',
  'opera://',
];

function isPageTarget(tab: TabEntry): boolean {
  const type = tab.type?.trim().toLowerCase();
  if (type && type !== 'page') return false;
  const url = (tab.url ?? '').trim().toLowerCase();
  return !NON_PAGE_URL_PREFIXES.some((prefix) => url.startsWith(prefix));
}

export async function raiseAgentBrowserWindow(
  runtime: RuntimeCall,
  options?: { sleep?: (ms: number) => Promise<void> },
): Promise<void> {
  const sleep = options?.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; attempt < FOCUS_ATTEMPTS; attempt += 1) {
    const state = await readTabState(runtime);
    if (state.targetId) {
      await focusTarget(runtime, state.targetId);
      return;
    }
    if (state.running) {
      const opened = await runtime.call({
        action: 'open',
        url: 'about:blank',
        background: false,
      });
      if (!opened.ok) {
        throw new Error(opened.message ?? 'Failed to open the Agent browser login tab');
      }
      const targetId = tabIdFromData(opened.data);
      if (!targetId) {
        throw new Error('Agent browser login tab opened without a target ID');
      }
      await focusTarget(runtime, targetId);
      return;
    }
    if (attempt < FOCUS_ATTEMPTS - 1) {
      await sleep(FOCUS_RETRY_MS);
    }
  }
}

async function focusTarget(runtime: RuntimeCall, targetId: string): Promise<void> {
  const focused = await runtime.call({ action: 'focus', targetId });
  if (!focused.ok) {
    throw new Error(focused.message ?? 'Failed to focus the Agent browser window');
  }
}

async function readTabState(
  runtime: RuntimeCall,
): Promise<{ running: boolean; targetId?: string }> {
  const tabsRes = await runtime.call({ action: 'tabs' });
  const data = tabsRes.data as
    | {
        running?: boolean;
        tabs?: Array<{
          targetId?: string;
          suggestedTargetId?: string;
          type?: string;
          url?: string;
        }>;
      }
    | undefined;
  const tabs = data?.tabs;
  const page = Array.isArray(tabs) ? tabs.find(isPageTarget) : undefined;
  return {
    running: data?.running === true,
    targetId: page?.suggestedTargetId ?? page?.targetId,
  };
}

function tabIdFromData(data: unknown): string | undefined {
  const tab = data as { targetId?: string; suggestedTargetId?: string } | undefined;
  return tab?.suggestedTargetId ?? tab?.targetId;
}
