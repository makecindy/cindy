import { AppFrame, mountPage, subscription } from '../../ui-page/harness';
import { AppearanceMotionContext } from '../../../src/renderer/appearance/AppearanceMotionContext';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { UsageFireworks } from '../../../src/renderer/features/usage-fireworks/UsageFireworks';
import { UsageFireworksProvider } from '../../../src/renderer/features/usage-fireworks/UsageFireworksProvider';
import { ToastContainer } from '../../../src/renderer/components/ui/toast';

const ownerId = 'usage-fixture';
const generation = 1;
let reads = 0;
setDataOwnerGeneration(ownerId, generation);

void mountPage({
  host: {
    maker: { usage: {
      getHistory: async () => ({ days: [
        { day: '2026-05-02', tokens: 100_000_000 },
        { day: '2026-12-15', tokens: ++reads === 1 ? 50_000_000 : 4_900_000_000 },
      ] }),
      onTodaySpendChanged: subscription('usageChanged'),
      onTodayTokensChanged: subscription('tokensChanged'),
    } },
    onWindowHiddenChange: subscription('windowHidden'),
  },
  render: (ctx) => (
    <AppearanceMotionContext.Provider value={ctx.case === 'reduced-motion'}>
      <UsageFireworksProvider ownerId={ownerId} generation={generation}>
        <AppFrame header={false}>
          <UsageFireworks />
          <div data-fixture-chat className="mx-auto flex w-full max-w-[680px] flex-col gap-5 p-6 pt-20 text-15">
            <div className="self-end rounded-xl bg-[var(--surface-chip)] px-4 py-3">
              {ctx.locale.startsWith('zh') ? '把今天的笔记整理成待办。' : 'Turn today’s notes into a to-do list.'}
            </div>
            <p>{ctx.locale.startsWith('zh') ? '已整理好待办，按优先顺序放进了笔记。' : 'I added the to-do list to your notes in priority order.'}</p>
          </div>
        </AppFrame>
        <ToastContainer />
      </UsageFireworksProvider>
    </AppearanceMotionContext.Provider>
  ),
});
