import { ipcMain } from 'electron';

import type {
  MyIssuesErrorCode,
  MyIssuesResult,
  MyIssuesSnapshot,
} from '../../shared/myIssues.js';
import { getMyIssuesService, getMyIssuesSnapshot } from '../github-issue/myIssuesRuntime.js';
import { isStaleAccountScopeError } from '../github-issue/myIssuesService.js';
import { createLogger } from '../logger.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { MAKER_INVOKE } from './channels.js';

const log = createLogger('maker-ipc/my-issues');

export type MyIssuesListResponse =
  | ({ success: true } & MyIssuesResult)
  | {
      success: false;
      error: MyIssuesErrorCode;
      items: [];
      githubEnhancement: null;
      githubEnhancementFailed: false;
      degraded: null;
      truncated: false;
    };

export interface MyIssuesSnapshotDeps {
  read: () => MyIssuesSnapshot | null;
}

export interface MyIssuesListDeps {
  list: (options: { force?: boolean }) => Promise<MyIssuesResult>;
}

export async function handleMyIssuesList(
  raw: unknown,
  deps: MyIssuesListDeps = { list: (options) => getMyIssuesService().list(options) },
): Promise<MyIssuesListResponse> {
  const force = !!(raw && typeof raw === 'object' && (raw as { force?: unknown }).force === true);
  try {
    const result = await deps.list({ force });
    return { success: true, ...result };
  } catch (err) {
    const stale = isStaleAccountScopeError(err);
    const detail = err instanceof Error ? err.message : String(err);
    if (stale) {
      log.debug('my issues list discarded after account switch', { detail });
    } else {
      log.warn('my issues list failed', { detail });
    }
    return {
      success: false,
      error: stale ? 'stale-account-scope' : 'unexpected',
      items: [],
      githubEnhancement: null,
      githubEnhancementFailed: false,
      degraded: null,
      truncated: false,
    };
  }
}

export async function handleMyIssuesSnapshot(
  deps: MyIssuesSnapshotDeps = { read: getMyIssuesSnapshot },
): Promise<MyIssuesSnapshot | null> {
  try {
    return deps.read();
  } catch (err) {
    log.warn('reading the my-issues snapshot failed', {
      detail: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export function registerMyIssuesIpc(): void {
  ipcMain.handle(MAKER_INVOKE.MY_ISSUES_SNAPSHOT, (event) => {
    assertTrustedAppRendererEvent(event);
    return handleMyIssuesSnapshot();
  });

  ipcMain.handle(MAKER_INVOKE.MY_ISSUES_LIST, (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    return handleMyIssuesList(raw);
  });
}
