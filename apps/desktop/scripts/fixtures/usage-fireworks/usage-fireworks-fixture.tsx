import { AppFrame, mountPage, subscription } from '../../ui-page/harness';
import { AppearanceMotionContext } from '../../../src/renderer/appearance/AppearanceMotionContext';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { UsageFireworks } from '../../../src/renderer/features/usage-fireworks/UsageFireworks';
import { UsageFireworksProvider } from '../../../src/renderer/features/usage-fireworks/UsageFireworksProvider';
import { TokenAchievementsCard } from '../../../src/renderer/features/usage-fireworks/TokenAchievementsCard';
import { ToastContainer } from '../../../src/renderer/components/ui/toast';

const ownerId = 'usage-fixture';
const generation = 1;
const todayKey = '2026-12-15';
let localTokens = 4_800_000_000;
setDataOwnerGeneration(ownerId, generation);

const usageChanged = (listener: (payload: unknown) => void) => subscription('usageChanged')((payload) => {
  localTokens = 9_800_000_000;
  listener(payload);
});

void mountPage({
  host: {
    maker: { usage: {
      getHistory: async ({ device }: { device: 'all' | 'local' }) => ({ todayKey, peerVersion: 1, days: device === 'all'
        ? [{ day: '2026-05-02', tokens: 200_000_000 }, { day: todayKey, tokens: 30_000_000 }]
        : [{ day: todayKey, tokens: localTokens }],
      }),
      onTodaySpendChanged: usageChanged,
      onTodayTokensChanged: usageChanged,
    } },
    onWindowHiddenChange: subscription('windowHidden'),
  },
  render: (ctx) => (
    <AppearanceMotionContext.Provider value={ctx.case === 'reduced-motion'}>
      <UsageFireworksProvider ownerId={ownerId} generation={generation}>
        <AppFrame header={false}>
          {ctx.case === 'milestones' ? (
            <div className="p-6"><TokenAchievementsCard /></div>
          ) : (
            <section className="relative h-full w-full bg-content-area">
              <UsageFireworks />
              <div data-fixture-chat className="mx-auto flex w-full max-w-[680px] flex-col gap-5 p-6 pt-20 text-15">
                <div className="self-end rounded-xl bg-[var(--surface-chip)] px-4 py-3">
                  {ctx.locale.startsWith('zh') ? '把今天的笔记整理成待办。' : 'Turn today’s notes into a to-do list.'}
                </div>
                <p>{ctx.locale.startsWith('zh') ? '已整理好待办，按优先顺序放进了笔记。' : 'I added the to-do list to your notes in priority order.'}</p>
              </div>
            </section>
          )}
        </AppFrame>
        <ToastContainer />
      </UsageFireworksProvider>
    </AppearanceMotionContext.Provider>
  ),
});
