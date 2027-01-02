import { mountPage, subscription } from '../../ui-page/harness';
import { ChatSessionFileProvider } from '../../../src/renderer/components/chat/ChatSessionFileContext';
import { FileLightbox } from '../../../src/renderer/components/chat/FileLightbox';
import { FileBodyView } from '../../../src/renderer/features/cc-agent/workdir-browse/FileBodyView';
import { MediaPreviewTabBody } from '../../../src/renderer/features/right-sidebar/plugins/media-preview/MediaPreviewTabBody';
import type { TabKindHostContext } from '../../../src/renderer/features/right-sidebar/types';
import { buildRemoteMediaUrl, isRemoteMediaUrl } from '../../../src/shared/remoteMediaUrl';
import { sampleVideo } from '../markdown-preview-find/sample-video';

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

const videoArrives = new Promise<void>((resolve) => {
  window.addEventListener('fixture:send-video', () => resolve(), { once: true });
});

function simulateVideoSource(playable: boolean) {
  const setAttribute = HTMLMediaElement.prototype.setAttribute;
  HTMLMediaElement.prototype.setAttribute = function simulate(name: string, value: string) {
    if (name !== 'src' || !isRemoteMediaUrl(value)) setAttribute.call(this, name, value);
    else if (playable) void videoArrives.then(() => setAttribute.call(this, name, sampleVideo));
    else queueMicrotask(() => this.dispatchEvent(new Event('error')));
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
    simulateVideoSource(ctx.case === 'opening' || ctx.case === 'files');
    const name = ctx.case === 'default' ? '发票归档.zip' : 'game-trailer-1080p.mp4';
    if (ctx.case === 'files' || ctx.case === 'sidebar') {
      return (
        <div className="flex h-screen bg-[var(--surface)] text-14 text-[var(--text-primary)]">
          <main className="min-w-0 flex-1 p-10">预告片剪好了，点开就能看。</main>
          <aside className="flex w-[640px] border-l border-[var(--border-default)]">
            {ctx.case === 'files' ? (
              <FileBodyView
                visible
                workdir="/fixture"
                relPath={name}
                deviceId="device-1"
                content={{ kind: 'stream', stat: { relPath: name, type: 'file', size: TOTAL, mtimeMs: Date.UTC(2026, 0, 5, 4) } }}
                videoStream={{
                  downloadInstead: () => {},
                  fetchCopy: async () => ({ cachePath: '/fixture/cache/game-trailer-1080p.mp4', stale: true }),
                }}
              />
            ) : (
              <MediaPreviewTabBody
                state={{
                  kind: 'video',
                  name,
                  src: buildRemoteMediaUrl({ kind: 'device', deviceId: 'device-1' }, `xdt-file://local/?path=/fixture/${name}`),
                }}
                ctx={{ workdir: '/fixture' } as TabKindHostContext}
              />
            )}
          </aside>
        </div>
      );
    }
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
