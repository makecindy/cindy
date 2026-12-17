import { useLayoutEffect, useState } from 'react';
import type { PrStatusResult, SessionPrRef } from '@cindy/maker-shared';
import { ctx, mountPage, subscription } from '../../ui-page/harness';
import { MarkdownRenderer } from '../../../src/renderer/components/chat/MarkdownRenderer';
import { PrLinkAddScope } from '../../../src/renderer/components/chat/PrLinkAddScope';
import { UserMessageUrlLink } from '../../../src/renderer/components/chat/UserMessageUrlLink';
import { ToastContainer } from '../../../src/renderer/components/ui/toast/ToastContainer';
import { Tooltip } from '../../../src/renderer/components/ui/tooltip';
import { PrRefsProvider } from '../../../src/renderer/contexts/PrRefsContext';
import { GitContextBadge } from '../../../src/renderer/features/cc-agent/GitContextBadge';
import type { Session } from '../../../src/renderer/lib/ccAgent.types';

const remote = ctx.case === 'add-closed-remote';
const session = {
  id: 'pr-order-fixture',
  workspaceKind: 'dialogue',
  deviceLinkDeviceId: remote ? 'fixture-device' : undefined,
} as Session;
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

const added = ctx.case === 'add-merged' ? refs[1] : remote ? refs[0] : null;
let linked = added ? refs.slice(2) : refs;
let notifyChanged: ((event: { sessionId: string }) => void) | undefined;
let finishReply: (() => void) | undefined;
let replyFinished: (() => void) | undefined;

function Reply({ url }: { url: string }) {
  const [streaming, setStreaming] = useState(true);
  useLayoutEffect(() => {
    finishReply = () => setStreaming(false);
    if (!streaming) replyFinished?.();
    return () => { finishReply = undefined; };
  }, [streaming]);
  return <MarkdownRenderer workingDir="" currentSessionId={session.id} content={url} isStreaming={streaming} />;
}

type ManageInput = { action: string; url?: string };
type StatusQuery = { prNumber: number };
const manage = async ({ action, url }: ManageInput) => {
  if (action === 'add' && added && url === added.url) {
    if (!remote) {
      await new Promise<void>((resolve) => {
        replyFinished = resolve;
        finishReply?.();
      });
    }
    linked = [added, ...linked];
    notifyChanged?.({ sessionId: session.id });
  }
  return linked;
};
const getStatuses = async (queries: StatusQuery[]) =>
  statuses.filter((item) => queries.some((query) => query.prNumber === item.prNumber));

void mountPage({
  route: '/sessions/pr-order-fixture',
  host: {
    localDb: { sessions: { get: async () => session }, sessionsPush: { onPatched: subscription('patch') } },
    deviceLink: {
      invoke: async (device: string, channel: string, [input]: unknown[]) => {
        if (!remote || device !== session.deviceLinkDeviceId) throw new Error('Unexpected device');
        if (channel === 'git-context:pr-refs:manage') return manage(input as ManageInput);
        if (channel === 'git-context:pr-refs:list') return linked;
        if (channel === 'git-context:pr-status') return getStatuses((input as { queries: StatusQuery[] }).queries);
        if (channel === 'git-context:get-for-session') return { workdir: null, head: null, source: null };
        throw new Error(channel);
      },
    },
    gitContext: {
      listAllPrRefs: async () => remote ? [] : linked,
      listPrRefs: async () => linked,
      managePrRefs: remote ? undefined : manage,
      getPrStatuses: getStatuses,
      getForSession: async () => ({ workdir: null, head: null, source: null }),
      onChanged: subscription('gitChanged'),
      onPrRefsChanged: (listener: typeof notifyChanged) => {
        notifyChanged = listener;
        return () => { notifyChanged = undefined; };
      },
      onPrStatusChanged: subscription('prStatusChanged'),
      onGithubConnected: subscription('githubConnected'),
    },
  },
  render: () => (
    <PrRefsProvider>
      <Tooltip.Provider>
        <div className="p-6">
          <GitContextBadge session={session} />
          {added && (
            <div className="mt-12">
              <PrLinkAddScope sessionId={session.id}>
                {remote ? (
                  <UserMessageUrlLink url={added.url} sessionId={session.id} />
                ) : (
                  <Reply url={added.url} />
                )}
              </PrLinkAddScope>
              <ToastContainer />
            </div>
          )}
        </div>
      </Tooltip.Provider>
    </PrRefsProvider>
  ),
});
