import { useEffect, useSyncExternalStore } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { SessionMessageStream } from '../../../src/renderer/features/cc-agent/CCAgentSessionView';
import type { ChatMessage } from '../../../src/renderer/lib/makerChatStore';
import { Button } from '../../../src/renderer/components/ui/button';
import photo from '../../../src/renderer/assets/bot-presets/cindy.png';
import { mountPage, subscription } from '../../ui-page/harness';

function session(id: string, turns: number) {
  const messages: ChatMessage[] = [];
  function push(message: Partial<ChatMessage>) {
    const index = messages.length;
    messages.push({
      clientId: id + '-' + index,
      createdAt: new Date(1700000000000 + index * 1000).toISOString(),
      ...message,
    } as ChatMessage);
  }
  for (let i = 0; i < turns; i++) {
    push({
      role: 'user', content: '查看第 ' + (i + 1) + ' 组测量数据',
      images: i % 7 === 0 && turns > 1 ? [{ url: photo, mimeType: 'image/png', originalName: 'sample.png' }] : undefined,
    });
    if (turns > 1 && i % 5 === 0) {
      const toolUseId = id + '-tool-' + i;
      push({ role: 'tool_use', toolUseId, toolName: 'Bash', toolInput: { command: 'echo ok' }, content: '' });
      push({ role: 'tool_result', toolUseId, content: 'ok' });
    }
    push({
      role: 'assistant', turnCompleted: true, assistantPhase: 'final_answer',
      content: '### ' + id + ' · 测量结果 ' + (i + 1) + '\n\n' +
        ('**统计范围** 覆盖本组所有观测值。\n\n| 项目 | 范围 |\n| --- | --- |\n| 时间 | 9–17 ms |\n| 数量 | 5 |\n\n').repeat(turns === 1 ? 1 : 2 + i % 5) +
        '已完成 ' + id + ' 的本组测量。',
    });
  }
  let snapshot = messages;
  let revision = 0;
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    read: () => snapshot,
    update() {
      const last = messages.at(-1)!;
      snapshot = [...messages.slice(0, -1), { ...last, content: last.content + ' · ' + ++revision }];
      listeners.forEach(listener => listener());
    },
  };
}

const sessions = {
  short: session('short', 1), long: session('long', 65),
  lead: session('lead', 65), worker: session('worker', 35),
};

function Pane({ id }: { id: keyof typeof sessions }) {
  const source = sessions[id];
  const messages = useSyncExternalStore(source.subscribe, source.read);
  const switchView = id === 'lead' || id === 'worker' ? 'collaboration' : 'task';
  return (
    <section data-pane={id} className="wallpaper-message-viewport flex min-w-0 flex-1 flex-col">
      <SessionMessageStream switchView={switchView} sessionId={id} messages={messages} workingDir="" historyLoaded bottomPadding={64} />
    </section>
  );
}

function Subject() {
  const navigate = useNavigate();
  const current = useLocation().pathname.split('/').at(-1) as keyof typeof sessions;
  useEffect(() => {
    if (document.body.dataset.mode !== 'stream') return;
    const timers = [50, 100, 150, 200].map(delay => setTimeout(sessions[current].update, delay));
    return () => timers.forEach(clearTimeout);
  }, [current]);
  function open(id: string) {
    if (document.body.dataset.mode !== 'quiet') {
      for (const delay of [24, 49]) setTimeout(sessions[current].update, delay);
    }
    navigate('/cc-agent/' + id);
  }
  return (
    <div className="flex h-screen bg-[var(--surface-base)]">
      <nav className="flex flex-col gap-2 p-3">
        <span className="text-12 text-[var(--text-secondary)]">验收样本，非产品界面</span>
        {(['short', 'long', 'lead'] as const).map((id) => (
          <Button key={id} data-testid={id} aria-pressed={current === id}
            variant={current === id ? 'primary' : 'secondary'} onClick={() => open(id)}>
            {{ short: '短会话', long: '普通长会话', lead: '协作会话' }[id]}
          </Button>
        ))}
      </nav>
      <Pane key={current} id={current} />
      {current === 'lead' && <Pane id="worker" />}
    </div>
  );
}

void mountPage({
  route: '/cc-agent/short',
  host: () => ({
    onSelectionContextMenuAddToChat: subscription('selection'),
    agentIsland: { onSessionActivity: subscription('activity') },
    maker: { polishWorkingStatus: async () => null },
  }),
  render: () => <Subject />,
});
