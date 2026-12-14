import { mountPage } from '../../ui-page/harness';
import { GlobalCompactionSettings } from '../../../src/renderer/components/settings/GlobalCompactionSettings';

mountPage({
  host: (ctx) => {
    let pct = ctx.data.customized ? 72 : 90;
    return {
      maker: {
        getGlobalModelCompaction: async () => ({
          pct,
          source: pct === 90 ? 'default' as const : 'global' as const,
        }),
        setGlobalModelCompaction: async (next: number | null) => {
          pct = next ?? 90;
        },
        onProvidersChanged: () => () => {},
      },
    };
  },
  render: () => (
    <div className="mx-auto flex h-screen w-full max-w-[720px] flex-col gap-6 bg-[var(--surface)] p-8">
      <GlobalCompactionSettings />
    </div>
  ),
});
