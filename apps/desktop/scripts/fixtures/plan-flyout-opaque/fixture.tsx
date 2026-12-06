import { mountPage } from '../../ui-page/harness';
import { useWallpaperBackground } from '../../../src/renderer/hooks/useWallpaperBackground';
import { TodoListCard, type TodoItem } from '../../../src/renderer/components/chat/TodoListCard';
import wallpaper from '../../../src/renderer/assets/wallpapers/cindy-window.webp';

const TODOS: TodoItem[] = [
  { content: 'Verify realtime schema and integration points', status: 'completed' },
  { content: 'Fix tool choice and voice activity settings', status: 'completed' },
  { content: 'Fix busy handoff queuing race condition', status: 'completed' },
  { content: 'Improve result narration and guardrails', status: 'completed' },
  { content: 'Add throttled intermediate progress feedback', status: 'completed' },
  { content: 'Run tests, typecheck, and visual verification', status: 'in_progress' },
];

function PlanFlyoutScene({ mode }: { mode: string }) {
  const isDesktop = mode === 'desktop-transparency';
  useWallpaperBackground({
    background: isDesktop ? undefined : `url("${wallpaper}")`,
    desktopBackground: isDesktop,
    visibility: 0.35,
    blur: 0,
    reducedMotion: true,
  });

  return (
    <section
      className="relative flex h-screen w-full flex-col bg-content-area text-[var(--text-primary)]"
      data-ui-page-subject
    >
      <div className="flex flex-1 flex-col justify-end gap-3 overflow-hidden px-12 pb-36 pt-8">
        <p className="text-14 italic text-[var(--text-secondary)]">
          Checking implementation status directly rather than relying on cached assumptions…
        </p>
        <p className="font-mono text-13 leading-6 text-[var(--text-primary)]">
          projects/example-app/src/session/handoffQueue.ts — matched 6 call sites across desktop and mobile
        </p>
        <p className="font-mono text-13 leading-6 text-[var(--text-primary)]">
          grep -E &quot;realtimeSession|voiceCall|queueState&quot; docs/specs/ | head -n 20
        </p>
        <p className="text-14 leading-6 text-[var(--text-primary)]">
          Verification is in progress. The expanded plan flyout sits directly over this conversation stream
          and must keep an opaque card surface so the underlying text never bleeds through.
        </p>
      </div>

      {/* Mirror CCAgentSessionView's bottom absolute composer overlay structure. */}
      <div className="pointer-events-none absolute bottom-0 left-10 right-10 flex flex-col items-center">
        <div className="pointer-events-none h-8 w-full">
          <div className="wallpaper-composer-fade h-full w-full bg-gradient-to-t from-[hsl(var(--content-area))] to-transparent" />
        </div>
        <div className="wallpaper-composer-zone pointer-events-auto flex w-full flex-col items-center bg-[hsl(var(--content-area))] pb-5">
          <div className="relative mb-1.5 flex w-full items-center justify-center">
            <TodoListCard todos={TODOS} animated maxWidth={420} onDismiss={() => {}} />
          </div>
          <div
            data-fixture-composer-box="true"
            className="h-14 w-full rounded-xl border border-[var(--chat-input-border)] bg-[var(--chat-input-bg)] px-4 py-3 text-13 text-[var(--text-tertiary)]"
          >
            Reply…
          </div>
        </div>
      </div>
    </section>
  );
}

mountPage({
  render: (ctx) => <PlanFlyoutScene mode={ctx.case} />,
});
