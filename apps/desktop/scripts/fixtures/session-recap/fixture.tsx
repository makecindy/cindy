import { useState } from 'react';
import { SessionMessageStream } from '../../../src/renderer/features/cc-agent/CCAgentSessionView';
import { SessionRecapCard } from '../../../src/renderer/components/chat/SessionRecapCard';
import type { ChatMessage } from '../../../src/renderer/lib/makerChatStore';
import type { SessionRecapRequest } from '../../../src/shared/sessionRecap';
import { mountPage, subscription, type UiPageContext } from '../../ui-page/harness';

const chinese = (locale: string) => locale.startsWith('zh');

function conversation(locale: string): ChatMessage[] {
  const text = chinese(locale)
    ? ['把《示例手册》拆成三章，每章配一张图。', '三章已经拆好，目录和交叉引用也更新了。\n\n第三章的配图还没定：线稿更清爽，实景更直观。你想用哪一种？']
    : ['Split the Example Handbook into three chapters with one image each.', 'The three chapters are ready, and the contents page and cross-references are updated.\n\nThe image for chapter three is still open: a line drawing is cleaner, a photo is more direct. Which one do you want?'];
  return [
    { role: 'user', clientId: 'u1', content: text[0], createdAt: '2026-11-24T14:26:00Z' },
    { role: 'assistant', clientId: 'a1', turnCompleted: true, assistantPhase: 'final_answer', content: text[1], createdAt: '2026-11-24T14:31:00Z' },
  ] as unknown as ChatMessage[];
}

const recapText = (locale: string) => chinese(locale)
  ? '《示例手册》已拆成三章，目录和交叉引用都已更新。第三章的配图还在等你选：线稿或实景。'
  : 'The Example Handbook is split into three chapters, with the contents page and cross-references updated. Chapter three is waiting for you to choose a line drawing or a photo.';

const calls: SessionRecapRequest[] = [];
let dismissed = false;

function Subject({ ctx }: { ctx: UiPageContext }) {
  const [busy, setBusy] = useState(false);
  return (
    <main className="flex h-screen flex-col bg-[hsl(var(--content-area))]" data-ui-page-subject>
      <section className="wallpaper-message-viewport flex min-h-0 flex-1 flex-col">
        <SessionMessageStream switchView="task" sessionId="handbook" messages={conversation(ctx.locale)} workingDir="" historyLoaded bottomPadding={16} />
      </section>
      <div className="flex flex-col px-4 pb-5">
        <SessionRecapCard sessionId="handbook" ownerKey={1} active busy={busy} style={{ width: 'min(100%, 720px)' }} />
        <button
          type="button"
          data-testid="toggle-busy"
          aria-label="Toggle running"
          className="mx-auto h-20 w-full max-w-[720px] rounded-2xl border border-[var(--border-default)] bg-[var(--surface-elevated)]"
          onClick={() => setBusy(value => !value)}
        />
      </div>
    </main>
  );
}

void mountPage({
  route: '/',
  host: ctx => ({
    onSelectionContextMenuAddToChat: subscription('selection'),
    agentIsland: { onSessionActivity: subscription('activity') },
    maker: { polishWorkingStatus: async () => null },
    localDb: { sessions: { recap: async (request: SessionRecapRequest) => {
      calls.push(request);
      document.body.dataset.recapCalls = calls.map(call => call.mode).join(',');
      if (request.mode === 'dismiss') dismissed = true;
      return { recap: dismissed ? null : { revision: 'a1', text: recapText(ctx.locale) } };
    } } },
  }),
  render: ctx => <Subject ctx={ctx} />,
});
