import { mountPage, subscription } from '../../ui-page/harness';
import { ChatSessionFileProvider } from '../../../src/renderer/components/chat/ChatSessionFileContext';
import { FileLightbox } from '../../../src/renderer/components/chat/FileLightbox';

const MB = 1024 * 1024;
const TOTAL = 64 * MB;

type Progress = { requestId?: string; received: number; total: number; phase: 'download' };
const listeners = new Set<(event: Progress) => void>();

function sampleCover() {
  const canvas = document.createElement('canvas');
  canvas.width = 1280;
  canvas.height = 720;
  const c = canvas.getContext('2d')!;
  const sky = c.createLinearGradient(0, 0, 0, 720);
  sky.addColorStop(0, '#24466b');
  sky.addColorStop(1, '#e8a87c');
  c.fillStyle = sky;
  c.fillRect(0, 0, 1280, 720);
  c.fillStyle = '#1c2b3a';
  c.beginPath();
  c.moveTo(0, 720);
  c.lineTo(0, 520);
  c.lineTo(320, 360);
  c.lineTo(620, 560);
  c.lineTo(900, 300);
  c.lineTo(1280, 540);
  c.lineTo(1280, 720);
  c.fill();
  c.fillStyle = '#ffffff';
  c.font = 'bold 56px sans-serif';
  c.fillText('SAMPLE TRAILER', 72, 128);
  return canvas.toDataURL('image/png');
}

(globalThis as { fixtureVideoCover?: string }).fixtureVideoCover = sampleCover();

function simulateVideoSource(playable: boolean) {
  const setAttribute = HTMLMediaElement.prototype.setAttribute;
  HTMLMediaElement.prototype.setAttribute = function simulate(name: string, value: string) {
    if (name !== 'src') setAttribute.call(this, name, value);
    else if (!playable) queueMicrotask(() => this.dispatchEvent(new Event('error')));
  };
}

mountPage({
  route: '/',
  host: () => ({
    fileBrowser: {
      chatFetch: ({ requestId }: { requestId: string }) => {
        const emit = (received: number) => {
          for (const listener of listeners) listener({ requestId, received, total: TOTAL, phase: 'download' });
        };
        const startedAt = performance.now();
        emit(20 * MB);
        setTimeout(() => {
          const seconds = (performance.now() - startedAt) / 1000;
          emit((20 + 4 * seconds) * MB);
        }, 1000);
        return new Promise(() => {});
      },
      chatCancel: async () => {},
      onTransferProgress: (listener: (event: Progress) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      onEvent: subscription('file-browser'),
    },
  }),
  render: (ctx) => {
    document.body.dataset.fixtureCase = ctx.case;
    simulateVideoSource(ctx.case === 'opening');
    const name = ctx.case === 'default' ? '发票归档.zip' : 'game-trailer-1080p.mp4';
    return (
      <ChatSessionFileProvider
        value={{ sessionId: 'fixture-session', workingDir: '/fixture', origin: { kind: 'device', deviceId: 'device-1' } }}
      >
        <main className="h-screen bg-[var(--surface)] p-10 text-14 text-[var(--text-primary)]">预告片剪好了，点开就能看。</main>
        <FileLightbox filePath={`/fixture/${name}`} forceModal onClose={() => {}} />
      </ChatSessionFileProvider>
    );
  },
});
