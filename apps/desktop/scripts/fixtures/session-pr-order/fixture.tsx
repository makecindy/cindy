import type { PrStatusResult, SessionPrRef } from '@cindy/maker-shared';
import { mountPage, subscription } from '../../ui-page/harness';
import { Tooltip } from '../../../src/renderer/components/ui/tooltip';
import { PrRefsProvider } from '../../../src/renderer/contexts/PrRefsContext';
import { GitContextBadge } from '../../../src/renderer/features/cc-agent/GitContextBadge';
import type { Session } from '../../../src/renderer/lib/ccAgent.types';

const session = { id: 'pr-order-fixture', workspaceKind: 'dialogue' } as Session;
const refs: SessionPrRef[] = [15, 14, 13, 12, 11].map((prNumber) => ({
  id: `ref-${prNumber}`,
  sessionId: session.id,
  owner: 'example',
  repo: 'sample',
  prNumber,
  url: `https://github.com/example/sample/pull/${prNumber}`,
  firstSeenAt: 1,
  lastSeenAt: prNumber,
  associationSource: 'explicit',
}));
const titles = ['最近提到的已关闭 PR', '最近提到的已合并 PR', '正在进行的 PR', '等待评审的 PR', '仍开放的 PR'];
const statuses: PrStatusResult[] = refs.map((ref, index) => ({
  ...ref,
  ok: true,
  status: ref.prNumber === 15 ? 'closed' : ref.prNumber === 14 ? 'merged' : 'open',
  title: titles[index],
  branch: ref.prNumber === 15 ? 'closed-work' : ref.prNumber === 14 ? 'finished-work' : 'active-work',
  htmlUrl: ref.url,
  unresolvedCount: 0,
}));

void mountPage({
  host: {
    gitContext: {
      listAllPrRefs: async () => refs,
      listPrRefs: async () => refs,
      managePrRefs: async () => refs,
      getPrStatuses: async (queries: { prNumber: number }[]) =>
        statuses.filter((item) => queries.some((query) => query.prNumber === item.prNumber)),
      getForSession: async () => ({ workdir: null, head: null, source: null }),
      onChanged: subscription('gitChanged'),
      onPrRefsChanged: subscription('prRefsChanged'),
      onPrStatusChanged: subscription('prStatusChanged'),
      onGithubConnected: subscription('githubConnected'),
    },
  },
  render: () => (
    <PrRefsProvider>
      <Tooltip.Provider>
        <div className="p-6">
          <GitContextBadge session={session} />
        </div>
      </Tooltip.Provider>
    </PrRefsProvider>
  ),
});
