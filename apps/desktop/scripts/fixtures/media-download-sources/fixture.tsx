import { mountPage } from '../../ui-page/harness';
import { MediaDownloadSourcesSection } from '../../../src/renderer/components/settings/MediaDownloadSourcesSection';

mountPage({
  host: (ctx) => {
    let hosts = [...((ctx.data.hosts as string[] | undefined) ?? [])];
    return {
      maker: {
        mediaDownloadSourcesGet: async () => {
          if (ctx.data.unavailable) throw new Error('unavailable');
          return { hosts };
        },
        mediaDownloadSourcesAdd: async (host: string) => ({ hosts: (hosts = [...hosts, host]) }),
        mediaDownloadSourcesRemove: async (host: string) => ({ hosts: (hosts = hosts.filter((item) => item !== host)) }),
      },
    };
  },
  render: (ctx) => (
    <div className="mx-auto p-6" style={{ maxWidth: ctx.data.narrow ? 360 : 720 }}>
      <MediaDownloadSourcesSection />
    </div>
  ),
});
