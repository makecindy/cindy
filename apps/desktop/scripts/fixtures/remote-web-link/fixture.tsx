import { mountPage } from '../../ui-page/harness';
import { ChatSessionFileProvider } from '../../../src/renderer/components/chat/ChatSessionFileContext';
import { MarkdownRenderer } from '../../../src/renderer/components/chat/MarkdownRenderer';
import { ToastContainer } from '../../../src/renderer/components/ui/toast/ToastContainer';
import { remoteProjectsStore } from '../../../src/renderer/features/device-link/remoteProjectsStore';

remoteProjectsStore.getDeviceName = () => 'Example Workstation';

mountPage({
  route: '/sessions/fixture',
  host: (ctx) => ({
    deviceLink: {
      openWebPage: async () => {
        if (ctx.data.code) throw new Error(`[${ctx.data.code}] fixture`);
        return { url: 'http://cindy-0123456789abcdef.localhost:49152/__cindy/open/fixture' };
      },
    },
  }),
  render: (ctx) => (
    <ChatSessionFileProvider value={{ sessionId: 'fixture-session', workingDir: '/fixture', origin: { kind: 'device', deviceId: 'fixture-device' } }}>
      <main style={{ padding: '96px 24px 24px', maxWidth: 620, margin: '0 auto' }}>
        <MarkdownRenderer workingDir="/fixture" currentSessionId="fixture-session" content={String(ctx.data.content)} />
        <ToastContainer />
      </main>
    </ChatSessionFileProvider>
  ),
});
