import { ipcMain } from 'electron';

import {
  handleMyIssuesList as listMyIssues,
  handleMyIssuesSnapshot as readMyIssues,
  type MyIssuesListDeps,
  type MyIssuesListResponse,
  type MyIssuesSnapshotDeps,
} from '../github-issue/myIssuesQueryCore.js';
import { getMyIssuesService, getMyIssuesSnapshot } from '../github-issue/myIssuesRuntime.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { MAKER_INVOKE } from './channels.js';

export type { MyIssuesListDeps, MyIssuesListResponse, MyIssuesSnapshotDeps };

export function handleMyIssuesList(
  raw: unknown,
  deps: MyIssuesListDeps = { list: (options) => getMyIssuesService().list(options) },
): Promise<MyIssuesListResponse> {
  return listMyIssues(raw, deps);
}

export function handleMyIssuesSnapshot(deps: MyIssuesSnapshotDeps = { read: getMyIssuesSnapshot }) {
  return readMyIssues(deps);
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
