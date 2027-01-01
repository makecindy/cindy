import { useSyncExternalStore } from 'react';
import { TurnChangesCard } from '../../../src/renderer/components/chat/TurnChangesCard';
import { ChatSessionFileProvider } from '../../../src/renderer/components/chat/ChatSessionFileContext';
import { LOCAL_FILE_ORIGIN } from '../../../src/renderer/lib/sessionFileOrigin';
import { parseGitDiffs } from '../../../src/main/git-review/diffParser';
import { ReviewTabBody } from '../../../src/renderer/features/right-sidebar/plugins/review/ReviewTabBody';
import { FileBrowserBody } from '../../../src/renderer/features/right-sidebar/plugins/file-browser/FileBrowserBody';
import '../../../src/renderer/features/right-sidebar/plugins/review';
import '../../../src/renderer/features/right-sidebar/plugins/file-browser';
import { getTabKind, hydrateTabState } from '../../../src/renderer/features/right-sidebar/registry';
import type { ReviewState } from '../../../src/renderer/features/right-sidebar/plugins/review';
import type { FileBrowserState } from '../../../src/renderer/features/right-sidebar/plugins/file-browser';
import { getBucket, subscribe, patchTabState, setActiveTab } from '../../../src/renderer/features/right-sidebar/store';
import type { TurnChangeSetDetail } from '../../../src/shared/turnChangeSet';
import { mountPage, ctx, subscription } from '../../ui-page/harness';

const sessionId = 'review-file-locate';
const workdir = String(ctx.data.workdir);
const patch = String(ctx.data.patch);
const diffs = parseGitDiffs(patch, { source: 'turn', idPrefix: 'turn-1' });
const changeSet: TurnChangeSetDetail = {
  id: 'turn-1', sessionId, anchorClientId: 'message', provider: 'codex', providerTurnId: null,
  cwd: workdir, state: 'complete', workspaceState: 'applied', isReversible: false,
  incompleteReasons: [], createdAt: 1, completedAt: 2, diffs,
  files: diffs, fileCount: diffs.length, additions: 2, deletions: 3,
};

type FixtureHost = (op: string, params: Record<string, unknown>) => Promise<unknown>;
const fileOperation = (op: string) => (params: Record<string, unknown>) =>
  (window as unknown as { fixtureFileOperation: FixtureHost }).fixtureFileOperation(op, params);

function Fixture() {
  const bucket = useSyncExternalStore(subscribe, () => getBucket(sessionId));
  return (
    <main className="flex h-screen gap-3 bg-content-area p-3">
      <div className="w-[420px] shrink-0 pt-8">
        <ChatSessionFileProvider value={{ sessionId, workingDir: workdir, origin: LOCAL_FILE_ORIGIN }}>
          <TurnChangesCard sessionId={sessionId} changeSet={changeSet} />
        </ChatSessionFileProvider>
      </div>
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-[var(--border-default)] bg-[var(--surface)]">
        <div className="flex gap-2 border-b border-[var(--border-default)] p-2">
          {bucket.tabs.map((tab) => (
            <button key={tab.id} type="button" aria-pressed={bucket.activeTabId === tab.id}
              onClick={() => void setActiveTab(sessionId, tab.id)}>
              {tab.kind === 'review' ? 'Review tab' : 'File browser tab'}
            </button>
          ))}
        </div>
        {bucket.tabs.map((tab) => {
          const active = bucket.activeTabId === tab.id;
          if (!tab.state) return null;
          const state = hydrateTabState(getTabKind(tab.kind), tab.state);
          const tabCtx = {
            tabId: tab.id, sessionId, workdir, remoteHostId: null, deviceLinkDeviceId: null,
            patchState: (update: unknown) => void patchTabState(sessionId, tab.id, (existing) => ({
              ...existing as object, ...update as object,
            })),
            onVisibilityChange: () => {}, setCloseInterceptor: () => () => {},
          };
          return (
            <div key={tab.id} className={active ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
              {tab.kind === 'review' && <ReviewTabBody state={state as ReviewState} ctx={tabCtx} active={active} />}
              {tab.kind === 'file-browser' && <FileBrowserBody state={state as FileBrowserState} ctx={tabCtx} active={active} />}
            </div>
          );
        })}
      </div>
    </main>
  );
}

void mountPage({
  host: {
    maker: {
      getTurnChangeSets: async () => [changeSet],
      listTurnChangeSets: async () => [changeSet],
      onTurnChangeSetUpdated: subscription('turn-changes'),
      getPendingInteractions: async () => [],
    },
    localDb: {
      sessions: { get: async () => ({ id: sessionId, agentKind: 'codex', workdir }) },
      messages: {
        list: async () => [{
          id: 'user-1', sessionId, role: 'user', content: 'Review the changes',
          clientId: ctx.case === 'detached-empty' ? 'newer-message' : changeSet.anchorClientId,
          createdAt: '2026-01-01T00:00:00.000Z', agentMeta: null, toolUseId: null,
        }],
      },
    },
    gitReview: {
      get: async () => {
        const raw = await fileOperation('diff')({ workdir });
        const repoRoot = await fileOperation('repoRoot')({ workdir });
        const changes = parseGitDiffs(String(raw), { source: 'unstaged' });
        return {
          scope: { vcs: 'git', repoRoot: String(repoRoot), workdir, branch: 'main', aheadBehind: { ahead: 0, behind: 0, upstream: null } },
          status: { files: [], stagedCount: 0, unstagedCount: changes.length, writeDisabledReasons: [] },
          diffs: { staged: [], unstaged: changes },
          summary: { dirty: true },
        };
      },
      commits: async () => ({ commits: [], branchBaseCandidates: [] }),
    },
    onSelectionContextMenuAddToChat: subscription('selection-context-menu'),
    search: { onEvent: subscription('search'), start: fileOperation('search') },
    rightSidebarWindow: { sendCommand: async () => 'attached' },
    fileBrowser: {
      listDir: fileOperation('listDir'), listAllFiles: fileOperation('listAllFiles'),
      readFile: fileOperation('readFile'), writeFile: fileOperation('writeFile'), stat: fileOperation('stat'),
      startWatch: async () => ({ ok: true }), stopWatch: async () => ({ ok: true }), onEvent: subscription('file'),
    },
    appShortcuts: { getState: async () => ({ platform: ctx.platform, overrides: {}, globalFailures: [] }), onChanged: subscription('shortcuts') },
  },
  render: () => <Fixture />,
});
