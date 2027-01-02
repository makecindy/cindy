import { useState } from 'react';
import { mountPage, subscription } from '../../ui-page/harness';
import { parseGitDiff } from '../../../src/main/git-review/diffParser';
import type { ReviewState } from '../../../src/renderer/features/right-sidebar/plugins/review';
import { ReviewTabBody } from '../../../src/renderer/features/right-sidebar/plugins/review/ReviewTabBody';
import { useReviewSender } from '../../../src/renderer/features/right-sidebar/plugins/review/reviewSender';

const sessionId = 'review-comments';
const workdir = '/shop';
const files = ['cart', 'delivery', 'discounts', 'orders', 'payments'].map(name => ({
  ...parseGitDiff(`@@ -12,3 +12,3 @@\n export function ${name}(items) {\n-  return items.length;\n+  return items.filter(isActive).length;\n }\n`, {
    source: 'unstaged', pathHint: `src/checkout/services/${name}.ts`, unifiedOnly: true,
  }),
  status: 'modified',
}));
const data = {
  scope: { vcs: 'git', repoRoot: workdir, workdir, branch: 'main', aheadBehind: { ahead: 0, behind: 0 } },
  status: { stagedCount: 0, unstagedCount: files.length, writeDisabledReasons: [] },
  diffs: { staged: [], unstaged: files },
  summary: { dirty: true },
};

function Fixture() {
  useReviewSender(sessionId, null, async () => true);
  const [state, setState] = useState<ReviewState>({
    descriptor: { kind: 'unstaged' }, messageSnapshot: null, jumpTarget: null,
    diffsExpanded: true, diffViewMode: 'unified', fileTreeVisible: false,
    wordWrap: true, wordDiff: false, hideWhitespace: false, richMarkdownPreview: true, branchBaseRef: null,
  });
  return (
    <main className="flex h-screen flex-col bg-[var(--surface)]">
      <ReviewTabBody
        state={state}
        ctx={{
          tabId: 'review', sessionId, workdir, remoteHostId: null, deviceLinkDeviceId: null,
          patchState: patch => setState(current => ({ ...current, ...(patch as Partial<ReviewState>) })),
          onVisibilityChange: () => {}, setCloseInterceptor: () => () => {},
        }}
      />
    </main>
  );
}

void mountPage({
  host: {
    gitReview: { get: async () => data, commits: async () => ({ commits: [], branchBaseCandidates: [] }) },
    maker: { listTurnChangeSets: async () => [], onTurnChangeSetUpdated: subscription('turn-changes') },
    localDb: { sessions: { get: async () => ({ id: sessionId, agentKind: 'codex', workdir }) } },
  },
  render: () => <Fixture />,
});
